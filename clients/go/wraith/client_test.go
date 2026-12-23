package wraith_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/Miracle656/wraith/clients/go/wraith"
)

func TestGetDecodesJSON(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/thing" {
			t.Errorf("path = %q, want /thing", r.URL.Path)
		}
		if got := r.URL.Query().Get("a"); got != "1" {
			t.Errorf("query a = %q, want 1", got)
		}
		if r.Header.Get("X-Api-Key") != "secret" {
			t.Errorf("missing custom header")
		}
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"name":"ok"}`))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL, wraith.WithHeader("X-Api-Key", "secret"))
	var out struct {
		Name string `json:"name"`
	}
	q := url.Values{}
	q.Set("a", "1")
	if err := c.Get(context.Background(), "/thing", q, &out); err != nil {
		t.Fatalf("Get: %v", err)
	}
	if out.Name != "ok" {
		t.Errorf("name = %q, want ok", out.Name)
	}
}

func TestGetReturnsAPIError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"boom"}`))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL)
	err := c.Get(context.Background(), "/x", nil, nil)
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	apiErr, ok := err.(*wraith.APIError)
	if !ok {
		t.Fatalf("error type = %T, want *wraith.APIError", err)
	}
	if apiErr.StatusCode != 500 {
		t.Errorf("status = %d, want 500", apiErr.StatusCode)
	}
	if apiErr.Message != "boom" {
		t.Errorf("message = %q, want boom", apiErr.Message)
	}
	if apiErr.Code != "" {
		t.Errorf("code = %q, want empty", apiErr.Code)
	}
	if apiErr.RetryAfter != 0 {
		t.Errorf("retryAfter = %v, want 0", apiErr.RetryAfter)
	}
}

func TestGetAPIErrorCases(t *testing.T) {
	tests := []struct {
		name           string
		status         int
		contentType    string
		retryAfterHdr  string
		body           string
		wantCode       string
		wantMessage    string
		wantRetryAfter time.Duration
		wantErrSubstr  string
	}{
		{
			name:          "error with code",
			status:        http.StatusBadRequest,
			contentType:   "application/json",
			body:          `{"error":"Unknown network","code":"invalid_network"}`,
			wantCode:      "invalid_network",
			wantMessage:   "Unknown network",
			wantErrSubstr: "400 (invalid_network): Unknown network",
		},
		{
			name:          "error without code",
			status:        http.StatusInternalServerError,
			contentType:   "application/json",
			body:          `{"error":"boom"}`,
			wantCode:      "",
			wantMessage:   "boom",
			wantErrSubstr: "500: boom",
		},
		{
			name:           "429 with Retry-After",
			status:         http.StatusTooManyRequests,
			contentType:    "application/json",
			retryAfterHdr:  "45",
			body:           `{"error":"Too many requests","code":"veil_rate_limited"}`,
			wantCode:       "veil_rate_limited",
			wantMessage:    "Too many requests",
			wantRetryAfter: 45 * time.Second,
			wantErrSubstr:  "429 (veil_rate_limited): Too many requests",
		},
		{
			name:          "HTML error page from proxy",
			status:        http.StatusBadGateway,
			contentType:   "text/html; charset=utf-8",
			body:          "<html><body><h1>502 Bad Gateway</h1></body></html>\n",
			wantCode:      "",
			wantMessage:   "<html><body><h1>502 Bad Gateway</h1></body></html>",
			wantErrSubstr: "502: <html><body><h1>502 Bad Gateway</h1></body></html>",
		},
		{
			name:          "JSON array body",
			status:        http.StatusBadRequest,
			contentType:   "application/json",
			body:          `["unexpected","error"]`,
			wantCode:      "",
			wantMessage:   `["unexpected","error"]`,
			wantErrSubstr: `400: ["unexpected","error"]`,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("content-type", tc.contentType)
				if tc.retryAfterHdr != "" {
					w.Header().Set("Retry-After", tc.retryAfterHdr)
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()

			c := wraith.New(srv.URL)
			err := c.Get(context.Background(), "/x", nil, nil)
			if err == nil {
				t.Fatal("expected error, got nil")
			}
			apiErr, ok := err.(*wraith.APIError)
			if !ok {
				t.Fatalf("error type = %T, want *wraith.APIError", err)
			}
			if apiErr.StatusCode != tc.status {
				t.Errorf("status = %d, want %d", apiErr.StatusCode, tc.status)
			}
			if apiErr.Code != tc.wantCode {
				t.Errorf("code = %q, want %q", apiErr.Code, tc.wantCode)
			}
			if apiErr.Message != tc.wantMessage {
				t.Errorf("message = %q, want %q", apiErr.Message, tc.wantMessage)
			}
			if apiErr.RetryAfter != tc.wantRetryAfter {
				t.Errorf("retryAfter = %v, want %v", apiErr.RetryAfter, tc.wantRetryAfter)
			}
			if !strings.Contains(apiErr.Error(), tc.wantErrSubstr) {
				t.Errorf("Error() = %q, want substring %q", apiErr.Error(), tc.wantErrSubstr)
			}
		})
	}
}

func TestBaseURLTrailingSlashTrimmed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Assert inside the handler so there is no cross-goroutine shared state
		// for the race detector to flag.
		if r.URL.Path != "/status" {
			t.Errorf("path = %q, want /status (no double slash)", r.URL.Path)
		}
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL+"/", wraith.WithHTTPClient(&http.Client{}))
	if err := c.Get(context.Background(), "/status", nil, nil); err != nil {
		t.Fatalf("Get: %v", err)
	}
}

func TestWithCopiesTheClient(t *testing.T) {
	var got []http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = append(got, r.Header.Clone())
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()

	base := wraith.New(srv.URL, wraith.WithHeader("x-example", "base"), wraith.WithHeader("X-Kept", "yes"))
	changed := base.With(wraith.WithHeader("X-Example", "changed"))
	for _, c := range []*wraith.Client{base, changed} {
		if err := c.Get(context.Background(), "/x", nil, nil); err != nil {
			t.Fatalf("Get: %v", err)
		}
	}

	if v := got[0].Get("X-Example"); v != "base" {
		t.Errorf("original client sent %q, want base", v)
	}
	if v := got[1].Get("X-Example"); v != "changed" {
		t.Errorf("copy sent %q, want changed", v)
	}
	if v := got[1].Get("X-Kept"); v != "yes" {
		t.Errorf("copy lost a header: %q", v)
	}
}
