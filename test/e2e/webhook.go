package e2e

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// webhookSigner signs test webhooks the way Kount 360 does: RSA-PSS SHA-256
// over timestamp + body, base64 in X-Event-Signature.
type webhookSigner struct {
	key       *rsa.PrivateKey
	publicB64 string // base64 DER (X.509 SubjectPublicKeyInfo), the format of the Kount portal key
}

func newWebhookSigner() (*webhookSigner, error) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		return nil, err
	}
	return &webhookSigner{key: key, publicB64: base64.StdEncoding.EncodeToString(der)}, nil
}

func (w *webhookSigner) sign(timestamp, body string) (string, error) {
	sum := sha256.Sum256([]byte(timestamp + body))
	sig, err := rsa.SignPSS(rand.Reader, w.key, crypto.SHA256, sum[:], &rsa.PSSOptions{SaltLength: 32})
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(sig), nil
}

// Event is a Kount 360 Order.StatusChange webhook body.
type Event struct {
	ID                string `json:"id"`
	EventType         string `json:"eventType"`
	APIVersion        string `json:"apiVersion"`
	ClientID          string `json:"clientId"`
	KountOrderID      string `json:"kountOrderId"`
	MerchantOrderID   string `json:"merchantOrderId"`
	OrderCreationDate string `json:"orderCreationDate"`
	EventDate         string `json:"eventDate"`
	FieldName         string `json:"fieldName"`
	OldValue          string `json:"oldValue"`
	NewValue          string `json:"newValue"`
}

func statusChange(cfg Config, orderNo, kountOrderID, oldValue, newValue string) Event {
	now := time.Now().UTC().Format(time.RFC3339)
	return Event{
		ID:                fmt.Sprintf("e2e-%s-%d", cfg.RunID, time.Now().UnixNano()),
		EventType:         "Order.StatusChange",
		APIVersion:        "v1",
		ClientID:          cfg.K360ClientID,
		KountOrderID:      kountOrderID,
		MerchantOrderID:   orderNo,
		OrderCreationDate: now,
		EventDate:         now,
		FieldName:         "status",
		OldValue:          oldValue,
		NewValue:          newValue,
	}
}

// FieldChange is one entry of an Order.Update event.
type FieldChange struct {
	Name     string `json:"name"`
	OldValue string `json:"oldValue,omitempty"`
	NewValue string `json:"newValue,omitempty"`
}

// OrderUpdate is a Kount 360 Order.Update webhook body (the event Kount's
// hosted Shopify, BigCommerce and WooCommerce integrations use).
type OrderUpdate struct {
	ID              string        `json:"id"`
	EventType       string        `json:"eventType"`
	APIVersion      string        `json:"apiVersion"`
	ClientID        string        `json:"clientId"`
	MerchantOrderID string        `json:"merchantOrderId"`
	OrderID         string        `json:"orderId"`
	EventDateTime   string        `json:"eventDateTime"`
	Fields          []FieldChange `json:"fields"`
}

func orderUpdate(cfg Config, orderNo, kountOrderID, oldValue, newValue string) OrderUpdate {
	return OrderUpdate{
		ID:              fmt.Sprintf("e2e-%s-%d", cfg.RunID, time.Now().UnixNano()),
		EventType:       "Order.Update",
		APIVersion:      "v1",
		ClientID:        cfg.K360ClientID,
		MerchantOrderID: orderNo,
		OrderID:         kountOrderID,
		EventDateTime:   time.Now().UTC().Format(time.RFC3339),
		Fields:          []FieldChange{{Name: "order.riskInquiry.decision", OldValue: oldValue, NewValue: newValue}},
	}
}

// sendRaw signs and posts any JSON body.
func (w *webhookSigner) sendRaw(cfg Config, v any) (int, error) {
	raw, _ := json.Marshal(v)
	ts := time.Now().UTC().Format(time.RFC3339)
	sig, err := w.sign(ts, string(raw))
	if err != nil {
		return 0, err
	}
	req, _ := http.NewRequest("POST", cfg.storefront()+"/Kount360-Webhook", strings.NewReader(string(raw)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Event-Timestamp", ts)
	req.Header.Set("X-Event-Signature", sig)
	resp, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		return 0, err
	}
	resp.Body.Close()
	return resp.StatusCode, nil
}

// sendOpts changes how a webhook is sent, to test rejections.
type sendOpts struct {
	timestamp string // default now
	tamper    bool   // change the body after signing
	noSign    bool   // leave out X-Event-Signature
}

// send posts a signed webhook to Kount360-Webhook and returns the HTTP status.
func (w *webhookSigner) send(cfg Config, ev Event, opts sendOpts) (int, string, error) {
	raw, _ := json.Marshal(ev)
	body := string(raw)
	ts := opts.timestamp
	if ts == "" {
		ts = time.Now().UTC().Format(time.RFC3339)
	}
	sig, err := w.sign(ts, body)
	if err != nil {
		return 0, "", err
	}
	if opts.tamper {
		body = strings.Replace(body, `"newValue":"`+ev.NewValue+`"`, `"newValue":"APPROVE"`, 1) + " "
	}
	req, _ := http.NewRequest("POST", cfg.storefront()+"/Kount360-Webhook", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Event-Timestamp", ts)
	if !opts.noSign {
		req.Header.Set("X-Event-Signature", sig)
	}
	resp, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(out), nil
}
