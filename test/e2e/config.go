package e2e

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Config is read from environment variables so the suite can run against any
// sandbox. Defaults match the Kount test sandbox zzgw-001 (site RefArchGlobal).
type Config struct {
	Host         string // sandbox short name, e.g. zzgw-001
	Site         string // SFCC site ID
	Locale       string // storefront locale in URLs
	Country      string // shipping/billing country
	ShipMethod   string // shipping method ID
	MasterPID    string // master product ID
	VariantQuery string // dwvar query that selects one variant

	ClientID     string // Account Manager API client ID (OCAPI/WebDAV)
	ClientSecret string // its secret (env or Keychain)

	K360ClientID string // Kount 360 client ID used by the store
	K360APIKey   string // optional; enables checks against the Kount 360 API

	RealWebhookKeyFile string // base64 public key from the Kount portal, restored after the webhook tests
	DDC                bool   // run the device data collector in headless Chrome
	Chrome             string // Chrome binary
	ResultsDir         string // where run logs are written
	RunID              string // unique per run; part of every test email
}

// fileEnv holds KEY=value lines from ~/.config/sfcc-kount-360/env (or
// $K360_ENV_FILE), the same file the scripts read. Process env wins.
var fileEnv = map[string]string{}

func loadEnvFile() {
	path := os.Getenv("K360_ENV_FILE")
	if path == "" {
		home, _ := os.UserHomeDir()
		path = filepath.Join(home, ".config/sfcc-kount-360/env")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "export "))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok {
			fileEnv[strings.TrimSpace(k)] = strings.Trim(strings.TrimSpace(v), `"'`)
		}
	}
}

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	if v := fileEnv[key]; v != "" {
		return v
	}
	return def
}

// keychain reads a generic password from the macOS Keychain; empty when missing.
func keychain(service, account string) string {
	out, err := exec.Command("security", "find-generic-password", "-a", account, "-s", service, "-w").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func loadConfig() (Config, error) {
	loadEnvFile()
	home, _ := os.UserHomeDir()
	c := Config{
		Host:               env("SFCC_HOST", "zzgw-001"),
		Site:               env("SFCC_SITE", "RefArchGlobal"),
		Locale:             env("SFCC_LOCALE", "en_GB"),
		Country:            env("SFCC_COUNTRY", "GB"),
		ShipMethod:         env("SFCC_SHIP_METHOD", "GBP001"),
		MasterPID:          env("SFCC_MASTER_PID", "25592386M"),
		VariantQuery:       env("SFCC_VARIANT_QUERY", "dwvar_25592386M_color=JJB52A0&dwvar_25592386M_size=9MD"),
		ClientID:           env("SFCC_CLIENT_ID", ""),
		K360ClientID:       env("K360_CLIENT_ID", "903594720695281"),
		RealWebhookKeyFile: env("K360_WEBHOOK_PUBLIC_KEY_FILE", filepath.Join(home, ".config/sfcc-kount-360/kount360-webhook-public-key.b64")),
		DDC:                env("E2E_DDC", "1") == "1",
		Chrome:             env("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
		ResultsDir:         env("E2E_RESULTS", "results"),
		RunID:              env("E2E_RUN_ID", time.Now().UTC().Format("0102150405")),
	}
	if c.ClientID == "" {
		return c, fmt.Errorf("SFCC_CLIENT_ID is not set (export it or put it in ~/.config/sfcc-kount-360/env)")
	}
	c.ClientSecret = env("SFCC_CLIENT_SECRET", "")
	if c.ClientSecret == "" {
		c.ClientSecret = keychain("sfcc-api-client", c.ClientID)
	}
	if c.ClientSecret == "" {
		return c, fmt.Errorf("no SFCC API client secret: set SFCC_CLIENT_SECRET or add Keychain item service=sfcc-api-client account=%s", c.ClientID)
	}
	c.K360APIKey = env("K360_API_KEY", "")
	if c.K360APIKey == "" {
		c.K360APIKey = keychain("kount360-api-key", c.K360ClientID)
	}
	if c.DDC {
		if _, err := os.Stat(c.Chrome); err != nil {
			c.DDC = false
		}
	}
	return c, nil
}

func (c Config) dx() string { return "https://" + c.Host + ".dx.commercecloud.salesforce.com" }
func (c Config) my() string { return "https://" + c.Host + ".my.commercecloud.salesforce.com" }

// storefront returns the controller base URL for the site and locale.
func (c Config) storefront() string {
	return c.my() + "/on/demandware.store/Sites-" + c.Site + "-Site/" + c.Locale
}

// email returns a unique address for one test case. The Kount 360 sandbox
// client has rules on the start of the address: "review" -> REVIEW,
// "decline" -> DECLINE; anything else is approved.
func (c Config) email(prefix, name string) string {
	return fmt.Sprintf("%s.e2e%s.%s@example.com", prefix, c.RunID, name)
}
