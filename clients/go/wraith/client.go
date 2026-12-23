// Package wraith provides the shared transport used by the resource-specific
// Wraith API client packages (transfers, accounts, assets, nfts, webhooks,
// status). Construct a *Client with New and hand it to a resource package:
//
//	c := wraith.New("https://wraith.example.com")
//	tc := transfers.New(c)
//	page, err := tc.Incoming(ctx, "GABC...", nil)
package wraith

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// DefaultTimeout is applied when no custom *http.Client is supplied.
const DefaultTimeout = 30 * time.Second

// Client is a thin, shared HTTP wrapper over the Wraith REST API. It is safe
// for concurrent use.
type Client struct {
	baseURL    string
	httpClient *http.Client
	headers    map[string]string
}

// Option configures a Client.
type Option func(*Client)

// WithHTTPClient sets a custom *http.Client (e.g. with a different timeout or
// transport).
func WithHTTPClient(h *http.Client) Option {
	return func(c *Client) {
		if h != nil {
			c.httpClient = h
		}
	}
}

// WithHeader adds a header sent with every request (e.g. an API key).
func WithHeader(key, value string) Option {
	return func(c *Client) {
		c.headers[http.CanonicalHeaderKey(key)] = value
	}
}

// With returns a copy of c with more options applied. c itself does not change.
func (c *Client) With(opts ...Option) *Client {
	copied := &Client{
		baseURL:    c.baseURL,
		httpClient: c.httpClient,
		headers:    make(map[string]string, len(c.headers)+len(opts)),
	}
	for k, v := range c.headers {
		copied.headers[k] = v
	}
	for _, opt := range opts {
		opt(copied)
	}
	return copied
}

// New creates a Client for the Wraith API rooted at baseURL.
func New(baseURL string, opts ...Option) *Client {
	c := &Client{
		baseURL:    strings.TrimRight(baseURL, "/"),
		httpClient: &http.Client{Timeout: DefaultTimeout},
		headers:    make(map[string]string),
	}
	for _, opt := range opts {
		opt(c)
	}
	return c
}

// APIError is returned when the API responds with a non-2xx status.
type APIError struct {
	// StatusCode is the HTTP status code of the response.
	StatusCode int
	// Code is the API's stable machine-readable "code" field, or empty when absent.
	Code string
	// Message is the API's "error" field, or the raw body when absent.
	Message string
	// RetryAfter is the parsed Retry-After header duration, when present.
	RetryAfter time.Duration
}

func (e *APIError) Error() string {
	switch {
	case e.Code != "" && e.Message != "":
		return fmt.Sprintf("wraith: api error %d (%s): %s", e.StatusCode, e.Code, e.Message)
	case e.Code != "":
		return fmt.Sprintf("wraith: api error %d (%s)", e.StatusCode, e.Code)
	case e.Message != "":
		return fmt.Sprintf("wraith: api error %d: %s", e.StatusCode, e.Message)
	default:
		return fmt.Sprintf("wraith: api error %d", e.StatusCode)
	}
}

// Get performs a GET against path (e.g. "/transfers/incoming/GABC"), attaching
// the given query, and decodes the JSON response body into out. A non-2xx
// status yields an *APIError. It is exported so resource packages in this
// module can share one transport.
func (c *Client) Get(ctx context.Context, path string, query url.Values, out any) error {
	u := c.baseURL + path
	if enc := query.Encode(); enc != "" {
		u += "?" + enc
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return fmt.Errorf("wraith: build request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	for k, v := range c.headers {
		req.Header.Set(k, v)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("wraith: request failed: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return fmt.Errorf("wraith: read body: %w", err)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, code := parseErrorBody(body)
		return &APIError{
			StatusCode: resp.StatusCode,
			Code:       code,
			Message:    msg,
			RetryAfter: parseRetryAfter(resp.Header.Get("Retry-After")),
		}
	}

	if out != nil {
		if err := json.Unmarshal(body, out); err != nil {
			return fmt.Errorf("wraith: decode response: %w", err)
		}
	}
	return nil
}

// parseErrorBody extracts the API's {"error": "...", "code": "..."} fields.
// When the body is not a JSON object or omits "error", message falls back to
// the trimmed raw body; code is left empty when absent.
func parseErrorBody(body []byte) (message, code string) {
	var parsed struct {
		Error string `json:"error"`
		Code  string `json:"code"`
	}
	if json.Unmarshal(body, &parsed) == nil {
		code = parsed.Code
		if parsed.Error != "" {
			return parsed.Error, code
		}
	}
	return strings.TrimSpace(string(body)), code
}

// parseRetryAfter parses an HTTP Retry-After header value, supporting both
// delay-seconds and HTTP-date formats. Returns 0 when absent or invalid.
func parseRetryAfter(v string) time.Duration {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0
	}
	if secs, err := strconv.Atoi(v); err == nil {
		if secs > 0 {
			return time.Duration(secs) * time.Second
		}
		return 0
	}
	if t, err := http.ParseTime(v); err == nil {
		if d := time.Until(t); d > 0 {
			return d
		}
	}
	return 0
}
