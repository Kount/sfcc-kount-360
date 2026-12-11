package e2e

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// SFCC is a small client for the sandbox: Account Manager token, OCAPI Data
// API, WebDAV, jobs and site imports.
type SFCC struct {
	cfg     Config
	http    *http.Client
	mu      sync.Mutex
	token   string
	expires time.Time
}

func newSFCC(cfg Config) *SFCC {
	return &SFCC{cfg: cfg, http: &http.Client{Timeout: 120 * time.Second}}
}

func (s *SFCC) bearer() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.token != "" && time.Now().Before(s.expires) {
		return s.token, nil
	}
	req, _ := http.NewRequest("POST", "https://account.demandware.com/dwsso/oauth2/access_token", strings.NewReader("grant_type=client_credentials"))
	req.SetBasicAuth(s.cfg.ClientID, s.cfg.ClientSecret)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := s.http.Do(req)
	if err != nil {
		return "", fmt.Errorf("token request: %w", err)
	}
	defer resp.Body.Close()
	var body struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
		Error       string `json:"error_description"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&body)
	if body.AccessToken == "" {
		return "", fmt.Errorf("token request failed: HTTP %d %s", resp.StatusCode, body.Error)
	}
	s.token = body.AccessToken
	s.expires = time.Now().Add(time.Duration(body.ExpiresIn-120) * time.Second)
	return s.token, nil
}

func (s *SFCC) do(method, rawURL string, body io.Reader, contentType string) (int, []byte, error) {
	tok, err := s.bearer()
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequest(method, rawURL, body)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := s.http.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, data, nil
}

// ocapi calls the Data API; HTTP >= 400 is an error.
func (s *SFCC) ocapi(method, path string, payload any) ([]byte, error) {
	var body io.Reader
	if payload != nil {
		b, _ := json.Marshal(payload)
		body = bytes.NewReader(b)
	}
	code, data, err := s.do(method, s.cfg.dx()+"/s/-/dw/data/v23_2"+path, body, "application/json")
	if err != nil {
		return nil, err
	}
	if code >= 400 {
		return data, fmt.Errorf("OCAPI %s %s: HTTP %d %s", method, path, code, truncate(string(data), 300))
	}
	return data, nil
}

func (s *SFCC) webdav(method, path string, body io.Reader) (int, []byte, error) {
	return s.do(method, s.cfg.dx()+"/on/demandware.servlet/webdav/Sites"+path, body, "")
}

// runJob starts a job and waits until it finishes. Returns the exit code.
func (s *SFCC) runJob(jobID string, payload any) (string, error) {
	if payload == nil {
		payload = map[string]any{}
	}
	data, err := s.ocapi("POST", "/jobs/"+jobID+"/executions", payload)
	if err != nil {
		return "", err
	}
	var exec struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(data, &exec)
	deadline := time.Now().Add(5 * time.Minute)
	for time.Now().Before(deadline) {
		time.Sleep(2 * time.Second)
		data, err = s.ocapi("GET", "/jobs/"+jobID+"/executions/"+exec.ID, nil)
		if err != nil {
			return "", err
		}
		var st struct {
			Status string `json:"execution_status"`
			Exit   struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"exit_status"`
		}
		_ = json.Unmarshal(data, &st)
		if st.Status == "finished" {
			if st.Exit.Code == "ERROR" {
				return st.Exit.Code, fmt.Errorf("job %s failed: %s", jobID, st.Exit.Message)
			}
			return st.Exit.Code, nil
		}
	}
	return "", fmt.Errorf("job %s did not finish in 5 minutes", jobID)
}

// siteImport zips the given files (path in archive -> content), uploads and
// imports them, and deletes the archive (it can hold keys).
func (s *SFCC) siteImport(files map[string]string) error {
	name := fmt.Sprintf("k360e2e_%d", time.Now().UnixNano())
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for p, content := range files {
		w, err := zw.Create(name + "/" + p)
		if err != nil {
			return err
		}
		_, _ = io.WriteString(w, content)
	}
	if err := zw.Close(); err != nil {
		return err
	}
	path := "/Impex/src/instance/" + name + ".zip"
	code, data, err := s.webdav("PUT", path, &buf)
	if err != nil || code >= 300 {
		return fmt.Errorf("upload %s: HTTP %d %v %s", path, code, err, truncate(string(data), 200))
	}
	defer s.webdav("DELETE", path, nil) //nolint:errcheck
	_, err = s.runJob("sfcc-site-archive-import", map[string]string{"file_name": name + ".zip"})
	return err
}

func xmlEscape(v string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
	return r.Replace(v)
}

// setPrefs imports site preferences for the configured site.
func (s *SFCC) setPrefs(prefs map[string]string) error {
	keys := make([]string, 0, len(prefs))
	for k := range prefs {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var rows strings.Builder
	for _, k := range keys {
		fmt.Fprintf(&rows, "            <preference preference-id=\"%s\">%s</preference>\n", k, xmlEscape(prefs[k]))
	}
	xml := `<?xml version="1.0" encoding="UTF-8"?>
<preferences xmlns="http://www.demandware.com/xml/impex/preferences/2007-03-31">
    <custom-preferences>
        <all-instances>
` + rows.String() + `        </all-instances>
    </custom-preferences>
</preferences>
`
	return s.siteImport(map[string]string{"sites/" + s.cfg.Site + "/preferences.xml": xml})
}

// setOrdersService turns the kount360.pf.orders service on or off. Off makes
// every Orders API call fail with SERVICE_UNAVAILABLE: a Kount outage without
// touching the API key.
func (s *SFCC) setOrdersService(enabled bool) error {
	xml := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<services xmlns="http://www.demandware.com/xml/impex/services/2014-09-26">
    <service service-id="kount360.pf.orders">
        <service-type>HTTP</service-type>
        <enabled>%t</enabled>
        <log-prefix>kount360-pf-orders</log-prefix>
        <comm-log-enabled>false</comm-log-enabled>
        <force-prd-enabled>false</force-prd-enabled>
        <mock-mode-enabled>false</mock-mode-enabled>
        <profile-id>kount360.pf.orders.profile</profile-id>
    </service>
</services>
`, enabled)
	return s.siteImport(map[string]string{"services.xml": xml})
}

// Order is one entry of the kount360_devtools order dump.
type Order struct {
	OrderNo            string         `json:"orderNo"`
	Created            string         `json:"created"`
	Status             string         `json:"status"`
	ConfirmationStatus string         `json:"confirmationStatus"`
	ExportStatus       string         `json:"exportStatus"`
	Email              string         `json:"email"`
	Total              string         `json:"total"`
	Custom             map[string]any `json:"custom"`
	Notes              []string       `json:"notes"`
}

func (o Order) str(key string) string {
	if v, ok := o.Custom[key]; ok && v != nil {
		return fmt.Sprint(v)
	}
	return ""
}

func (o Order) String() string {
	return fmt.Sprintf("%s %s/%s kount360Status=%s decision=%s kountOrderId=%s device=%s",
		o.OrderNo, o.Status, o.ConfirmationStatus, o.str("kount360Status"), o.str("kount360Decision"), o.str("kount360OrderId"), o.str("kount360DeviceId"))
}

// orders runs the dev dump job and returns recent orders keyed by email.
// The dump has no API equivalent: the Data API cannot read orders.
func (s *SFCC) orders() (map[string]Order, []byte, error) {
	req := "{}"
	if from := firstOrderNo(); from != "" {
		req = `{"fromOrderNo":"` + from + `"}`
	}
	if code, _, err := s.webdav("PUT", "/Impex/src/kount360dev/request-"+s.cfg.Site+".json", strings.NewReader(req)); err != nil || code >= 300 {
		return nil, nil, fmt.Errorf("write dump request: HTTP %d %v", code, err)
	}
	if _, err := s.runJob("Kount360Dev-DumpOrders-"+s.cfg.Site, nil); err != nil {
		return nil, nil, fmt.Errorf("%w (is kount360_devtools deployed and its job imported? see AGENTS.md)", err)
	}
	code, data, err := s.webdav("GET", "/Impex/src/kount360dev/orders-"+s.cfg.Site+".json", nil)
	if err != nil || code != 200 {
		return nil, data, fmt.Errorf("read order dump: HTTP %d %v", code, err)
	}
	var list []Order
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, data, err
	}
	byEmail := map[string]Order{}
	for _, o := range list {
		if prev, ok := byEmail[o.Email]; !ok || o.OrderNo > prev.OrderNo {
			byEmail[o.Email] = o
		}
	}
	return byEmail, data, nil
}

var displayName = regexp.MustCompile(`<displayname>([^<]*)`)

// logLines returns today's lines from log files whose name contains pattern.
func (s *SFCC) logLines(pattern string) ([]string, error) {
	req := "<?xml version=\"1.0\"?><propfind xmlns=\"DAV:\"><prop><displayname/></prop></propfind>"
	tok, err := s.bearer()
	if err != nil {
		return nil, err
	}
	r, _ := http.NewRequest("PROPFIND", s.cfg.dx()+"/on/demandware.servlet/webdav/Sites/Logs", strings.NewReader(req))
	r.Header.Set("Authorization", "Bearer "+tok)
	r.Header.Set("Depth", "1")
	resp, err := s.http.Do(r)
	if err != nil {
		return nil, err
	}
	data, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	day := time.Now().UTC().Format("20060102")
	var lines []string
	for _, m := range displayName.FindAllStringSubmatch(string(data), -1) {
		name := m[1]
		if !strings.Contains(name, pattern) || !strings.Contains(name, day) {
			continue
		}
		code, body, err := s.webdav("GET", "/Logs/"+url.PathEscape(name), nil)
		if err != nil || code != 200 {
			continue
		}
		lines = append(lines, strings.Split(string(body), "\n")...)
	}
	return lines, nil
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n] + "..."
	}
	return s
}
