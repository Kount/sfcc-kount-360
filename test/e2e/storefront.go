package e2e

import (
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// CheckoutResult is what the storefront returned for one guest checkout.
type CheckoutResult struct {
	Email        string
	OrderID      string // empty when the order failed
	Error        bool
	ErrorMessage string
	RedirectURL  string
	CollectorURL string // device data collector script on Checkout-Begin; empty when not rendered
	DDCResult    string // DDC-END when the collector finished in headless Chrome
}

var (
	reCSRF      = regexp.MustCompile(`name="csrf_token" value="([^"]+)"`)
	reShipment  = regexp.MustCompile(`data-shipment-uuid="([^"]+)"`)
	reCollector = regexp.MustCompile(`https://[a-z]+\.kaptcha\.com/collect/sdk\?m=[^"']+`)
)

type shopper struct {
	t    testing.TB
	cfg  Config
	http *http.Client
}

func newShopper(t testing.TB, cfg Config) *shopper {
	jar, _ := cookiejar.New(nil)
	return &shopper{t: t, cfg: cfg, http: &http.Client{Jar: jar, Timeout: 90 * time.Second}}
}

func (s *shopper) get(route string) ([]byte, error) {
	resp, err := s.http.Get(s.cfg.storefront() + "/" + route)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return body, fmt.Errorf("GET %s: HTTP %d", route, resp.StatusCode)
	}
	return body, nil
}

func (s *shopper) post(route string, form url.Values) ([]byte, error) {
	start := time.Now()
	resp, err := s.http.PostForm(s.cfg.storefront()+"/"+route, form)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	logf(s.t, "POST %s -> HTTP %d (%d bytes, %s)", route, resp.StatusCode, len(body), time.Since(start).Round(time.Millisecond))
	if resp.StatusCode >= 400 {
		dump(s.t, "response "+route, body)
		return body, fmt.Errorf("POST %s: HTTP %d", route, resp.StatusCode)
	}
	return body, nil
}

// checkout runs a guest checkout through the real SFRA controllers, the same
// requests a browser sends, with test card 4111 1111 1111 1111.
func (s *shopper) checkout(email string, runDDC bool) (CheckoutResult, error) {
	res := CheckoutResult{Email: email}
	c := s.cfg
	logf(s.t, "checkout start email=%s site=%s host=%s", email, c.Site, c.Host)

	body, err := s.get("Product-Variation?pid=" + c.MasterPID + "&" + c.VariantQuery + "&quantity=1")
	if err != nil {
		return res, err
	}
	var variation struct {
		Product struct {
			ID string `json:"id"`
		} `json:"product"`
	}
	if err := json.Unmarshal(body, &variation); err != nil || variation.Product.ID == "" {
		dump(s.t, "Product-Variation", body)
		return res, fmt.Errorf("Product-Variation returned no product id (search index or product data missing?)")
	}
	if _, err := s.post("Cart-AddProduct", url.Values{"pid": {variation.Product.ID}, "quantity": {"1"}, "options": {"[]"}}); err != nil {
		return res, err
	}

	page, err := s.get("Checkout-Begin")
	if err != nil {
		return res, err
	}
	csrf := first(reCSRF, page)
	shipment := first(reShipment, page)
	res.CollectorURL = html.UnescapeString(string(reCollector.Find(page)))
	logf(s.t, "Checkout-Begin csrf=%t shipment=%s collector=%q", csrf != "", shipment, res.CollectorURL)
	if csrf == "" || shipment == "" {
		dump(s.t, "Checkout-Begin", page)
		return res, fmt.Errorf("Checkout-Begin page has no csrf token or shipment (cart empty?)")
	}
	if runDDC && res.CollectorURL != "" {
		res.DDCResult = s.runCollector(res.CollectorURL)
	}

	addr := map[string]string{"address1": "10 Downing St", "city": "London", "state": "", "postal": "SW1A 2AA", "phone": "02079460000"}
	if c.Country == "US" {
		addr = map[string]string{"address1": "1 Main St", "city": "Boise", "state": "ID", "postal": "83702", "phone": "2085551234"}
	}
	p := "dwfrm_shipping_shippingAddress_addressFields_"
	if _, err := s.post("CheckoutShippingServices-SubmitShipping", url.Values{
		"originalShipmentUUID": {shipment}, "shipmentUUID": {shipment},
		p + "firstName": {"Jane"}, p + "lastName": {"Doe"}, p + "address1": {addr["address1"]}, p + "address2": {""},
		p + "country": {c.Country}, p + "states_stateCode": {addr["state"]}, p + "city": {addr["city"]},
		p + "postalCode": {addr["postal"]}, p + "phone": {addr["phone"]},
		"dwfrm_shipping_shippingAddress_shippingMethodID": {c.ShipMethod}, "csrf_token": {csrf},
	}); err != nil {
		return res, err
	}
	if _, err := s.post("CheckoutServices-SubmitCustomer", url.Values{"dwfrm_coCustomer_email": {email}, "csrf_token": {csrf}}); err != nil {
		return res, err
	}
	b := "dwfrm_billing_"
	payment, err := s.post("CheckoutServices-SubmitPayment", url.Values{
		"addressSelector": {"new"}, b + "addressFields_firstName": {"Jane"}, b + "addressFields_lastName": {"Doe"},
		b + "addressFields_address1": {addr["address1"]}, b + "addressFields_address2": {""}, b + "addressFields_city": {addr["city"]},
		b + "addressFields_postalCode": {addr["postal"]}, b + "addressFields_country": {c.Country},
		b + "addressFields_states_stateCode": {addr["state"]}, b + "contactInfoFields_phone": {addr["phone"]},
		b + "paymentMethod": {"CREDIT_CARD"}, b + "creditCardFields_cardType": {"Visa"},
		b + "creditCardFields_cardNumber": {"4111111111111111"}, b + "creditCardFields_expirationMonth": {"12"},
		b + "creditCardFields_expirationYear": {fmt.Sprint(time.Now().Year() + 4)}, b + "creditCardFields_securityCode": {"123"},
		"csrf_token": {csrf},
	})
	if err != nil {
		return res, err
	}
	if strings.Contains(string(payment), `"error":true`) {
		dump(s.t, "SubmitPayment", payment)
		return res, fmt.Errorf("SubmitPayment returned an error (see run log)")
	}

	place, err := s.post("CheckoutServices-PlaceOrder", url.Values{"csrf_token": {csrf}})
	if err != nil {
		return res, err
	}
	dump(s.t, "PlaceOrder", place)
	var po struct {
		Error        bool   `json:"error"`
		ErrorMessage string `json:"errorMessage"`
		OrderID      string `json:"orderID"`
		RedirectURL  string `json:"redirectUrl"`
	}
	if err := json.Unmarshal(place, &po); err != nil {
		return res, fmt.Errorf("PlaceOrder did not return JSON (script error on the server? check the error log): %s", truncate(string(place), 300))
	}
	res.Error, res.ErrorMessage, res.OrderID, res.RedirectURL = po.Error, po.ErrorMessage, po.OrderID, po.RedirectURL
	logf(s.t, "PlaceOrder order=%q error=%t message=%q redirect=%q ddc=%q", res.OrderID, res.Error, res.ErrorMessage, res.RedirectURL, res.DDCResult)
	return res, nil
}

// runCollector loads the Kount collector script in headless Chrome, the same
// way the checkout page does, and waits for its collect-end callback.
func (s *shopper) runCollector(collectorURL string) string {
	dir, err := os.MkdirTemp("", "k360-ddc-")
	if err != nil {
		return "error: " + err.Error()
	}
	defer os.RemoveAll(dir)
	page := filepath.Join(dir, "ddc.html")
	content := `<html><head><title>DDC-START</title></head><body class="kaxsdc" data-event="load"><div class="kaxsdc" data-event="load"></div>
<script src="` + html.EscapeString(collectorURL) + `"></script>
<script>var c=new ka.ClientSDK();c.setupCallback({'collect-end':function(){document.title='DDC-END';},'collect-begin':function(){document.title='DDC-BEGIN';}});c.autoLoadEvents();</script></body></html>`
	if err := os.WriteFile(page, []byte(content), 0o600); err != nil {
		return "error: " + err.Error()
	}
	start := time.Now()
	cmd := exec.Command(s.cfg.Chrome, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
		"--user-data-dir="+filepath.Join(dir, "profile"), "--virtual-time-budget=10000", "--dump-dom", "file://"+page)
	var out syncBuffer
	cmd.Stdout = &out
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return "error: " + err.Error()
	}
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	// Chrome often keeps running after --dump-dom; the DOM is printed once the
	// virtual time budget is used up, so stop it after a fixed wait.
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
	}
	title := regexp.MustCompile(`<title>([^<]*)`).FindSubmatch(out.Bytes())
	result := "no-callback"
	if title != nil {
		result = string(title[1])
	}
	logf(s.t, "device data collector: %s in %s", result, time.Since(start).Round(time.Millisecond))
	return result
}

func first(re *regexp.Regexp, b []byte) string {
	m := re.FindSubmatch(b)
	if m == nil {
		return ""
	}
	return string(m[1])
}

// syncBuffer is a bytes.Buffer safe for the Chrome stdout writer goroutine.
type syncBuffer struct {
	mu  sync.Mutex
	buf []byte
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf = append(b.buf, p...)
	return len(p), nil
}

func (b *syncBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]byte(nil), b.buf...)
}
