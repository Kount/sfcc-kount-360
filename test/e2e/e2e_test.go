package e2e

// End-to-end tests for int_kount360 against a real SFCC sandbox and the
// Kount 360 sandbox. Run from test/e2e:
//
//	E2E=1 go test -v -count=1 -timeout 30m .
//
// See AGENTS.md at the repository root for prerequisites, what each test
// covers and how to read a failure.

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

var (
	cfg     Config
	sf      *SFCC
	signer  *webhookSigner
	k360    *kount360
	runMu   sync.Mutex
	placed  = map[string]string{} // test case -> order number, for the log checks
	logPath string
)

var minOrderNo string // lowest order number placed in this run; the order dump scans from here

func notePlaced(orderNo string) {
	if orderNo == "" {
		return
	}
	runMu.Lock()
	defer runMu.Unlock()
	if minOrderNo == "" || orderNo < minOrderNo {
		minOrderNo = orderNo
	}
}

func firstOrderNo() string {
	runMu.Lock()
	defer runMu.Unlock()
	return minOrderNo
}

func remember(name, orderNo string) {
	runMu.Lock()
	defer runMu.Unlock()
	placed[name] = orderNo
}

func placedOrder(name string) string {
	runMu.Lock()
	defer runMu.Unlock()
	return placed[name]
}

func TestMain(m *testing.M) {
	if os.Getenv("E2E") != "1" {
		fmt.Println("e2e: skipped. These tests change site preferences and place orders on a real sandbox; set E2E=1 to run them (see AGENTS.md).")
		os.Exit(0)
	}
	os.Exit(run(m))
}

func run(m *testing.M) int {
	var err error
	cfg, err = loadConfig()
	if err != nil {
		fmt.Println("e2e: config:", err)
		return 2
	}
	if logPath, err = rlog.open(cfg.ResultsDir, cfg.RunID); err != nil {
		fmt.Println("e2e: cannot create run log:", err)
		return 2
	}
	defer rlog.close()
	say("run %s: host=%s site=%s locale=%s ddc=%t kount360Api=%t log=%s", cfg.RunID, cfg.Host, cfg.Site, cfg.Locale, cfg.DDC, cfg.K360APIKey != "", logPath)

	sf = newSFCC(cfg)
	if err := preflight(); err != nil {
		say("PREFLIGHT FAILED: %v", err)
		return 2
	}
	if signer, err = newWebhookSigner(); err != nil {
		say("cannot create webhook test key: %v", err)
		return 2
	}
	k360 = newKount360(cfg.K360APIKey)

	say("setting baseline: Kount 360 on (SANDBOX, fail-closed), webhooks on with a per-run test key, orders service on")
	if err := baseline(); err != nil {
		say("baseline failed: %v", err)
		return 2
	}
	code := m.Run()
	restore()
	say("run %s finished: exit=%d, full log: %s", cfg.RunID, code, logPath)
	return code
}

// preflight fails fast with a useful message when the sandbox is not usable.
func preflight() error {
	resp, err := http.Get(cfg.storefront() + "/Home-Show")
	if err != nil {
		return fmt.Errorf("storefront not reachable: %w (sandbox stopped? scripts/sandbox.sh status %s)", err, cfg.Host)
	}
	resp.Body.Close()
	if resp.StatusCode >= 500 {
		return fmt.Errorf("storefront %s returned HTTP %d (sandbox stopped, site offline, or no active code version)", cfg.storefront(), resp.StatusCode)
	}
	if _, err := sf.bearer(); err != nil {
		return err
	}
	if _, err := sf.ocapi("GET", "/code_versions", nil); err != nil {
		return fmt.Errorf("%w (OCAPI permissions missing? see AGENTS.md, Environments)", err)
	}
	return nil
}

func baselinePrefs() map[string]string {
	return map[string]string{
		"kount360Enabled":          "true",
		"kount360Environment":      "SANDBOX",
		"kount360ClientId":         cfg.K360ClientID,
		"kount360FailOpen":         "false",
		"kount360WebhooksEnabled":  "true",
		"kount360WebhookPublicKey": signer.publicB64,
		"kount360LogPayloads":      "false",
	}
}

func baseline() error {
	if err := sf.setOrdersService(true); err != nil {
		return err
	}
	return sf.setPrefs(baselinePrefs())
}

// restore puts the store back to its normal state: integration on, and the
// real Kount portal webhook key so portal actions keep working.
func restore() {
	_ = sf.setOrdersService(true)
	prefs := map[string]string{"kount360Enabled": "true", "kount360FailOpen": "false", "kount360WebhooksEnabled": "true", "kount360LogPayloads": "false"}
	if key, err := os.ReadFile(cfg.RealWebhookKeyFile); err == nil && len(strings.TrimSpace(string(key))) > 100 {
		prefs["kount360WebhookPublicKey"] = strings.TrimSpace(string(key))
		say("restoring the real Kount 360 webhook public key from %s", cfg.RealWebhookKeyFile)
	} else {
		say("WARNING: %s not found; the store keeps this run's test webhook key and will reject real Kount 360 webhooks until kount360WebhookPublicKey is set again", cfg.RealWebhookKeyFile)
	}
	if err := sf.setPrefs(prefs); err != nil {
		say("WARNING: restore failed: %v", err)
	}
}

// expect is the order state a test case should end in.
type expect struct {
	status       string // order status, e.g. NEW, FAILED, CANCELLED
	confirmation string // CONFIRMED or NOTCONFIRMED
	kount360     string // kount360Status; "" means the attribute must be empty
	kountOrder   bool   // kount360OrderId must be set
	device       bool   // kount360DeviceId must be set
	export       string // export status (EXPORTREADY, NOTEXPORTED); "" = not checked
}

func checkOrder(t *testing.T, name string, o Order, ok bool, want expect) {
	t.Helper()
	if !ok {
		t.Errorf("%s: no order found for this checkout in the order dump", name)
		return
	}
	logf(t, "%s: %s", name, o)
	if o.Status != want.status {
		t.Errorf("%s: order %s status=%s, want %s", name, o.OrderNo, o.Status, want.status)
	}
	if want.confirmation != "" && o.ConfirmationStatus != want.confirmation {
		t.Errorf("%s: order %s confirmation=%s, want %s", name, o.OrderNo, o.ConfirmationStatus, want.confirmation)
	}
	if got := o.str("kount360Status"); got != want.kount360 {
		t.Errorf("%s: order %s kount360Status=%q, want %q (notes: %v)", name, o.OrderNo, got, want.kount360, o.Notes)
	}
	if want.export != "" && o.ExportStatus != want.export {
		t.Errorf("%s: order %s export=%s, want %s", name, o.OrderNo, o.ExportStatus, want.export)
	}
	if want.kountOrder && o.str("kount360OrderId") == "" {
		t.Errorf("%s: order %s has no kount360OrderId", name, o.OrderNo)
	}
	if want.device && o.str("kount360DeviceId") == "" {
		t.Errorf("%s: order %s has no kount360DeviceId: Kount did not match device data to session %s", name, o.OrderNo, o.str("kount360DeviceSessionId"))
	}
}

func mustCheckout(t *testing.T, email string, ddc bool) CheckoutResult {
	t.Helper()
	res, err := newShopper(t, cfg).checkout(email, ddc)
	if err != nil {
		t.Fatalf("checkout %s: %v", email, err)
	}
	notePlaced(res.OrderID)
	return res
}

func orders(t *testing.T) map[string]Order {
	t.Helper()
	all, raw, err := sf.orders()
	if err != nil {
		t.Fatalf("order dump: %v", err)
	}
	dump(t, "order dump", raw)
	return all
}

// TestCheckoutDecisions: Kount 360 approve, review and decline through the real
// SFRA checkout, with device data collected in headless Chrome for approve.
func TestCheckoutDecisions(t *testing.T) {
	cases := []struct {
		name   string
		prefix string
		ddc    bool
		want   expect
	}{
		{"approve", "approve", cfg.DDC, expect{"NEW", "CONFIRMED", "APPROVED", true, cfg.DDC, "EXPORTREADY"}},
		{"review", "review", false, expect{"NEW", "NOTCONFIRMED", "REVIEW", true, false, "NOTEXPORTED"}},
		{"decline", "decline", false, expect{"FAILED", "", "DECLINED", true, false, ""}},
	}
	results := map[string]CheckoutResult{}
	for _, c := range cases {
		email := cfg.email(c.prefix, "decision")
		res := mustCheckout(t, email, c.ddc)
		results[c.name] = res
		if res.CollectorURL == "" {
			t.Errorf("%s: device data collector script not rendered on Checkout-Begin", c.name)
		} else if !strings.Contains(res.CollectorURL, "m="+cfg.K360ClientID) {
			t.Errorf("%s: collector URL %s does not use client ID %s", c.name, res.CollectorURL, cfg.K360ClientID)
		}
		if c.ddc && res.DDCResult != "DDC-END" {
			// headless Chrome does not always fire collect-end; the real check is
			// kount360DeviceId below (Kount matched device data to the session)
			logf(t, "%s: collector callback: %s", c.name, res.DDCResult)
		}
		switch c.name {
		case "decline":
			if !res.Error || !strings.Contains(res.RedirectURL+res.ErrorMessage, "kount360") {
				t.Errorf("decline: PlaceOrder should fail with the kount360 error code, got error=%t message=%q redirect=%q", res.Error, res.ErrorMessage, res.RedirectURL)
			} else {
				checkDeclinePage(t, res.RedirectURL)
			}
		default:
			if res.Error || res.OrderID == "" {
				t.Errorf("%s: PlaceOrder failed: %q", c.name, res.ErrorMessage)
			}
		}
	}

	all := orders(t)
	for _, c := range cases {
		o, ok := all[results[c.name].Email]
		checkOrder(t, c.name, o, ok, c.want)
		if ok {
			remember("decision-"+c.name, o.OrderNo)
			checkKount(t, c.name, o)
		}
	}
}

// checkDeclinePage: the shopper sees the cartridge's message, not a missing resource key.
func checkDeclinePage(t *testing.T, redirect string) {
	t.Helper()
	resp, err := http.Get(cfg.my() + redirect)
	if err != nil {
		t.Errorf("decline page: %v", err)
		return
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(body), "We could not complete your order") {
		dump(t, "decline page", body)
		t.Errorf("decline page does not show message.error.kount360 (see run log)")
	} else {
		logf(t, "decline page shows the kount360 message")
	}
}

// checkKount reads the order back from the Kount 360 API (when an API key is available).
func checkKount(t *testing.T, name string, o Order) {
	t.Helper()
	if k360 == nil || o.str("kount360OrderId") == "" {
		return
	}
	ko, raw, err := k360.order(o.str("kount360OrderId"))
	dump(t, "Kount 360 order "+o.str("kount360OrderId"), raw)
	if err != nil {
		logf(t, "%s: Kount 360 API check skipped: %v", name, err)
		return
	}
	if ko.Order.MerchantOrderID != o.OrderNo {
		t.Errorf("%s: Kount 360 has merchantOrderId=%s, want %s", name, ko.Order.MerchantOrderID, o.OrderNo)
	}
	if d := o.str("kount360Decision"); d != "" && ko.Order.RiskInquiry.Decision != "" && !strings.EqualFold(ko.Order.RiskInquiry.Decision, d) {
		t.Errorf("%s: Kount 360 decision=%s, order has %s", name, ko.Order.RiskInquiry.Decision, d)
	}
}

// TestOutage: Kount 360 unreachable (orders service disabled). Fail-closed flags
// the order for review; fail-open places it normally. Both record ERROR.
func TestOutage(t *testing.T) {
	if err := sf.setOrdersService(false); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := sf.setOrdersService(true); err != nil {
			t.Errorf("re-enable orders service: %v", err)
		}
		if err := sf.setPrefs(map[string]string{"kount360FailOpen": "false"}); err != nil {
			t.Errorf("reset fail-open: %v", err)
		}
	}()

	closed := mustCheckout(t, cfg.email("approve", "failclosed"), false)
	if err := sf.setPrefs(map[string]string{"kount360FailOpen": "true"}); err != nil {
		t.Fatal(err)
	}
	open := mustCheckout(t, cfg.email("approve", "failopen"), false)
	for _, r := range []CheckoutResult{closed, open} {
		if r.Error || r.OrderID == "" {
			t.Errorf("%s: an outage must never block the order, got %q", r.Email, r.ErrorMessage)
		}
	}

	all := orders(t)
	o, ok := all[closed.Email]
	checkOrder(t, "fail-closed", o, ok, expect{"NEW", "NOTCONFIRMED", "ERROR", false, false, "NOTEXPORTED"})
	remember("outage-closed", o.OrderNo)
	o, ok = all[open.Email]
	checkOrder(t, "fail-open", o, ok, expect{"NEW", "CONFIRMED", "ERROR", false, false, "EXPORTREADY"})
	remember("outage-open", o.OrderNo)
}

// TestDisabled: kount360Enabled off. No collector, no Kount call, order placed normally.
func TestDisabled(t *testing.T) {
	if err := sf.setPrefs(map[string]string{"kount360Enabled": "false"}); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := sf.setPrefs(map[string]string{"kount360Enabled": "true"}); err != nil {
			t.Errorf("re-enable: %v", err)
		}
	}()
	res := mustCheckout(t, cfg.email("decline", "disabled"), false)
	if res.CollectorURL != "" {
		t.Errorf("collector rendered while disabled: %s", res.CollectorURL)
	}
	if res.Error || res.OrderID == "" {
		t.Errorf("disabled: order should be placed even with a decline email, got %q", res.ErrorMessage)
	}
	o, ok := orders(t)[res.Email]
	checkOrder(t, "disabled", o, ok, expect{"NEW", "CONFIRMED", "", false, false, "EXPORTREADY"})
}

// TestWebhooks: signed Order.StatusChange events, rejections, the queue job,
// redelivery, out-of-order events and the webhooks switch.
func TestWebhooks(t *testing.T) {
	create := []struct{ name, prefix string }{
		{"r-to-a", "review"}, {"r-to-d", "review"}, {"a-to-d", "approve"}, {"hold", "approve"}, {"off", "approve"},
		{"upd-r-to-a", "review"}, {"upd-final", "approve"},
	}
	emails := map[string]string{}
	for _, c := range create {
		emails[c.name] = mustCheckout(t, cfg.email(c.prefix, "wh-"+c.name), false).Email
	}
	all := orders(t)
	no := map[string]Order{}
	for name, email := range emails {
		o, ok := all[email]
		if !ok {
			t.Fatalf("%s: order not found", name)
		}
		no[name] = o
	}

	send := func(label string, ev Event, opts sendOpts, wantCode int) {
		t.Helper()
		code, body, err := signer.send(cfg, ev, opts)
		logf(t, "webhook %s: order=%s %s->%s event=%s -> HTTP %d %s", label, ev.MerchantOrderID, ev.OldValue, ev.NewValue, ev.ID, code, truncate(body, 100))
		if err != nil {
			t.Errorf("webhook %s: %v", label, err)
		} else if code != wantCode {
			t.Errorf("webhook %s: HTTP %d, want %d", label, code, wantCode)
		}
	}
	ev := func(name, oldV, newV string) Event {
		return statusChange(cfg, no[name].OrderNo, no[name].str("kount360OrderId"), oldV, newV)
	}

	// rejected: nothing may be queued
	send("tampered", ev("r-to-a", "REVIEW", "DECLINE"), sendOpts{tamper: true}, 403)
	send("expired", ev("r-to-a", "REVIEW", "DECLINE"), sendOpts{timestamp: time.Now().Add(-2 * time.Hour).UTC().Format(time.RFC3339)}, 403)
	send("unsigned", ev("r-to-a", "REVIEW", "DECLINE"), sendOpts{noSign: true}, 403)
	// accepted but ignored by the job
	unknownType := ev("r-to-a", "REVIEW", "DECLINE")
	unknownType.EventType = "Order.SomethingElse"
	send("unknown-event", unknownType, sendOpts{}, 200)
	unknownOrder := statusChange(cfg, "E2E"+cfg.RunID, "", "REVIEW", "APPROVE")
	send("unknown-order", unknownOrder, sendOpts{}, 200)
	// applied
	approve := ev("r-to-a", "REVIEW", "APPROVE")
	send("review-to-approve", approve, sendOpts{}, 200)
	send("review-to-decline", ev("r-to-d", "REVIEW", "DECLINE"), sendOpts{}, 200)
	send("approve-to-decline", ev("a-to-d", "APPROVE", "DECLINE"), sendOpts{}, 200)
	send("approve-to-hold", ev("hold", "APPROVE", "HOLD"), sendOpts{}, 200)
	send("redelivered-before-job", approve, sendOpts{}, 200)
	// Order.Update (Shopify-style): applied for REVIEW->APPROVE, ignored when the old decision was final
	for _, u := range []struct {
		label string
		ev    OrderUpdate
	}{
		{"order-update-review-to-approve", orderUpdate(cfg, no["upd-r-to-a"].OrderNo, no["upd-r-to-a"].str("kount360OrderId"), "REVIEW", "APPROVE")},
		{"order-update-from-final", orderUpdate(cfg, no["upd-final"].OrderNo, no["upd-final"].str("kount360OrderId"), "APPROVE", "DECLINE")},
	} {
		code, err := signer.sendRaw(cfg, u.ev)
		logf(t, "webhook %s: order=%s -> HTTP %d", u.label, u.ev.MerchantOrderID, code)
		if err != nil || code != 200 {
			t.Errorf("webhook %s: HTTP %d %v", u.label, code, err)
		}
	}

	if _, err := sf.runJob("Kount360PF-ProcessWebhookQueue-"+cfg.Site, nil); err != nil {
		t.Fatalf("webhook queue job: %v", err)
	}

	// after the job: redelivery and an out-of-order (older) event must not change the order
	send("redelivered-after-job", approve, sendOpts{}, 200)
	stale := ev("r-to-a", "REVIEW", "DECLINE")
	stale.EventDate = time.Now().Add(-1 * time.Hour).UTC().Format(time.RFC3339)
	send("out-of-order", stale, sendOpts{}, 200)
	// webhooks switched off: accepted (200) but not queued
	if err := sf.setPrefs(map[string]string{"kount360WebhooksEnabled": "false"}); err != nil {
		t.Fatal(err)
	}
	send("webhooks-off", ev("off", "APPROVE", "DECLINE"), sendOpts{}, 200)
	if err := sf.setPrefs(map[string]string{"kount360WebhooksEnabled": "true"}); err != nil {
		t.Fatal(err)
	}
	if _, err := sf.runJob("Kount360PF-ProcessWebhookQueue-"+cfg.Site, nil); err != nil {
		t.Fatalf("webhook queue job: %v", err)
	}

	all = orders(t)
	got := func(name string) (Order, bool) { o, ok := all[emails[name]]; return o, ok }
	o, ok := got("r-to-a")
	checkOrder(t, "review->approve (+redelivered, +out-of-order decline)", o, ok, expect{"NEW", "CONFIRMED", "APPROVED", true, false, "EXPORTREADY"})
	if n := countNotes(o, "Status change"); n != 1 {
		t.Errorf("review->approve: %d status-change notes, want 1 (redelivered event applied again?) notes=%v", n, o.Notes)
	}
	remember("wh-r-to-a", o.OrderNo)
	o, ok = got("r-to-d")
	checkOrder(t, "review->decline", o, ok, expect{"CANCELLED", "", "DECLINED", true, false, ""})
	o, ok = got("a-to-d")
	checkOrder(t, "approve->decline", o, ok, expect{"CANCELLED", "", "DECLINED", true, false, ""})
	o, ok = got("hold")
	checkOrder(t, "approve->hold", o, ok, expect{"NEW", "NOTCONFIRMED", "REVIEW", true, false, "NOTEXPORTED"})
	o, ok = got("upd-r-to-a")
	checkOrder(t, "Order.Update review->approve", o, ok, expect{"NEW", "CONFIRMED", "APPROVED", true, false, "EXPORTREADY"})
	o, ok = got("upd-final")
	checkOrder(t, "Order.Update from final APPROVE (ignored)", o, ok, expect{"NEW", "CONFIRMED", "APPROVED", true, false, "EXPORTREADY"})
	o, ok = got("off")
	checkOrder(t, "webhooks off", o, ok, expect{"NEW", "CONFIRMED", "APPROVED", true, false, "EXPORTREADY"})
}

func countNotes(o Order, text string) int {
	n := 0
	for _, note := range o.Notes {
		if strings.Contains(note, text) {
			n++
		}
	}
	return n
}

// TestLogs: the cartridge's structured log lines exist for what this run did,
// and no secrets or card numbers are logged. Needs Custom Log Settings
// "kount360" at INFO (see AGENTS.md).
func TestLogs(t *testing.T) {
	want := []struct {
		label string
		parts []string
	}{
		{"device data collector", []string{"event=ddc.rendered"}},
		{"approve result", []string{"event=checkout.result", "orderNo=" + placedOrder("decision-approve"), "decision=APPROVE"}},
		{"review result", []string{"event=checkout.result", "orderNo=" + placedOrder("decision-review"), "decision=REVIEW"}},
		{"review export held", []string{"event=checkout.export-held", "orderNo=" + placedOrder("decision-review")}},
		{"outage", []string{"event=checkout.kount-unavailable", "orderNo=" + placedOrder("outage-closed")}},
		{"orders call failed", []string{"event=orders.failed"}},
		{"webhook bad signature", []string{"event=webhook.rejected", "reason=bad-signature"}},
		{"webhook expired", []string{"event=webhook.rejected", "reason=expired-timestamp"}},
		{"webhook unsigned", []string{"event=webhook.rejected", "reason=missing-signature"}},
		{"webhook queued", []string{"event=webhook.queued"}},
		{"webhook redelivered", []string{"event=webhook.duplicate"}},
		{"webhooks off", []string{"event=webhook.ignored"}},
		{"event applied", []string{"event=events.applied", "merchantOrderId=" + placedOrder("wh-r-to-a"), "action=confirmed"}},
		{"event duplicate", []string{"event=events.duplicate", "merchantOrderId=" + placedOrder("wh-r-to-a")}},
		{"event stale", []string{"event=events.stale", "merchantOrderId=" + placedOrder("wh-r-to-a")}},
		{"unknown order", []string{"event=events.unknown-order", "merchantOrderId=E2E" + cfg.RunID}},
		{"job summary", []string{"event=job.done"}},
	}
	var lines []string
	missing := want
	deadline := time.Now().Add(90 * time.Second)
	for len(missing) > 0 && time.Now().Before(deadline) {
		var err error
		if lines, err = sf.logLines("custom-kount360"); err != nil {
			t.Fatalf("read logs: %v", err)
		}
		missing = nil
		for _, w := range want {
			if !hasLine(lines, w.parts) {
				missing = append(missing, w)
			}
		}
		if len(missing) > 0 {
			time.Sleep(10 * time.Second)
		}
	}
	logf(t, "read %d kount360 log lines", len(lines))
	if len(lines) < 2 {
		t.Fatalf("no kount360 log for today: set Business Manager > Administration > Operations > Custom Log Settings, logger kount360 = INFO")
	}
	for _, w := range missing {
		t.Errorf("log line missing (%s): want a line containing %v", w.label, w.parts)
	}
	for _, l := range lines {
		if strings.Contains(l, "4111111111111111") {
			t.Errorf("card number in log: %s", truncate(l, 200))
		}
		if cfg.K360APIKey != "" && strings.Contains(l, cfg.K360APIKey) {
			t.Errorf("Kount 360 API key in log")
		}
	}
	var ours []string
	for _, l := range lines {
		if strings.Contains(l, "e2e"+cfg.RunID) || strings.Contains(l, "E2E"+cfg.RunID) {
			ours = append(ours, l)
		}
	}
	dump(t, "kount360 log lines mentioning this run", []byte(strings.Join(ours, "\n")))
}

func hasLine(lines, parts []string) bool {
	for _, l := range lines {
		all := true
		for _, p := range parts {
			if !strings.Contains(l, p) {
				all = false
				break
			}
		}
		if all {
			return true
		}
	}
	return false
}
