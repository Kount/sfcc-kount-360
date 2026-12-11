package e2e

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// kount360 reads orders back from the Kount 360 sandbox API to confirm what
// the cartridge sent. Optional: only used when K360_API_KEY (or the Keychain
// item kount360-api-key) is available.
type kount360 struct {
	apiKey string
	token  string
	http   *http.Client
}

const (
	k360AuthURL   = "https://login-uat.equifax.com/as/token"
	k360OrdersURL = "https://api-sandbox.kount.com/commerce/v2/orders/"
)

func newKount360(apiKey string) *kount360 {
	if apiKey == "" {
		return nil
	}
	return &kount360{apiKey: apiKey, http: &http.Client{Timeout: 30 * time.Second}}
}

func (k *kount360) bearer() (string, error) {
	if k.token != "" {
		return k.token, nil
	}
	req, _ := http.NewRequest("POST", k360AuthURL, strings.NewReader("grant_type=client_credentials&scope=k1_integration_api"))
	req.Header.Set("Authorization", "Basic "+k.apiKey)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := k.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var body struct {
		AccessToken string `json:"access_token"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&body)
	if body.AccessToken == "" {
		return "", fmt.Errorf("Kount 360 token: HTTP %d", resp.StatusCode)
	}
	k.token = body.AccessToken
	return k.token, nil
}

// KountOrder is the part of the Orders API response the suite checks.
type KountOrder struct {
	Order struct {
		OrderID         string `json:"orderId"`
		MerchantOrderID string `json:"merchantOrderId"`
		DeviceSessionID string `json:"deviceSessionId"`
		RiskInquiry     struct {
			Decision string `json:"decision"`
		} `json:"riskInquiry"`
	} `json:"order"`
}

func (k *kount360) order(kountOrderID string) (KountOrder, []byte, error) {
	var out KountOrder
	tok, err := k.bearer()
	if err != nil {
		return out, nil, err
	}
	req, _ := http.NewRequest("GET", k360OrdersURL+kountOrderID, nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := k.http.Do(req)
	if err != nil {
		return out, nil, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 {
		return out, data, fmt.Errorf("GET order %s: HTTP %d", kountOrderID, resp.StatusCode)
	}
	err = json.Unmarshal(data, &out)
	return out, data, err
}
