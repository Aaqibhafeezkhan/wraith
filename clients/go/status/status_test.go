package status_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Miracle656/wraith/clients/go/status"
	"github.com/Miracle656/wraith/clients/go/wraith"
)

func TestGet(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/status" {
			t.Errorf("path = %q", r.URL.Path)
		}
		w.Header().Set("content-type", "application/json")
		// Real /status response shape from the handler in src/api.ts,
		// including status, network, networks, the snake_case alias, the
		// per-network loop stats spread into each networks entry, and the
		// dependencies/cache fields the client does not model.
		_, _ = w.Write([]byte(`{
			"ok": true,
			"status": "healthy",
			"network": "testnet",
			"lastIndexedLedger": 100,
			"last_indexed_ledger": 100,
			"latestLedger": 102,
			"lagLedgers": 2,
			"startedAt": "2025-01-01T00:00:00.000Z",
			"uptimeSeconds": 3600,
			"totalIndexed": 5000,
			"networks": {
				"testnet": {
					"lastIndexedLedger": 100,
					"latestLedger": 102,
					"lagLedgers": 2,
					"running": true,
					"startedAt": "2025-01-01T00:00:00.000Z",
					"uptimeSeconds": 3600,
					"totalIndexed": 5000,
					"watching": 3
				}
			},
			"dependencies": {"railsUsable": true, "dependencies": {}, "boundMs": 900000},
			"dependency_status_bound_ms": 900000,
			"cache": {"enabled": false, "state": "disabled", "serving": false}
		}`))
	}))
	defer srv.Close()

	c := status.New(wraith.New(srv.URL))
	st, err := c.Get(context.Background())
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if !st.OK {
		t.Errorf("OK = false, want true")
	}
	if st.Status != "healthy" {
		t.Errorf("Status = %q, want healthy", st.Status)
	}
	if st.Network != "testnet" {
		t.Errorf("Network = %q, want testnet", st.Network)
	}
	if st.LastIndexedLedger == nil || *st.LastIndexedLedger != 100 {
		t.Errorf("LastIndexedLedger = %v, want 100", st.LastIndexedLedger)
	}
	if st.LatestLedger == nil || *st.LatestLedger != 102 {
		t.Errorf("LatestLedger = %v, want 102", st.LatestLedger)
	}
	if st.LagLedgers == nil || *st.LagLedgers != 2 {
		t.Errorf("LagLedgers = %v, want 2", st.LagLedgers)
	}
	if st.TotalIndexed != 5000 {
		t.Errorf("TotalIndexed = %d, want 5000", st.TotalIndexed)
	}
	if len(st.Networks) != 1 {
		t.Errorf("Networks len = %d, want 1", len(st.Networks))
	}
	tn, ok := st.Networks["testnet"]
	if !ok {
		t.Fatal("Networks[testnet] missing")
	}
	if !tn.Running {
		t.Errorf("Networks[testnet].Running = false, want true")
	}
	if tn.LastIndexedLedger == nil || *tn.LastIndexedLedger != 100 {
		t.Errorf("Networks[testnet].LastIndexedLedger = %v, want 100", tn.LastIndexedLedger)
	}
	if tn.LatestLedger == nil || *tn.LatestLedger != 102 {
		t.Errorf("Networks[testnet].LatestLedger = %v, want 102", tn.LatestLedger)
	}
	if tn.LagLedgers == nil || *tn.LagLedgers != 2 {
		t.Errorf("Networks[testnet].LagLedgers = %v, want 2", tn.LagLedgers)
	}
	if tn.Reason != "" {
		t.Errorf("Networks[testnet].Reason = %q, want empty", tn.Reason)
	}
}

// The degraded /status body: ledger fields are null (indexer has not
// committed a ledger, latest ledger unknown), so every *int64 must come
// back nil rather than 0, and a non-running network carries a reason.
func TestGetDegradedNullLedgers(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/status" {
			t.Errorf("path = %q", r.URL.Path)
		}
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{
			"ok": true,
			"status": "degraded",
			"network": "testnet",
			"stale": true,
			"lastIndexedLedger": null,
			"last_indexed_ledger": null,
			"latestLedger": null,
			"lagLedgers": null,
			"startedAt": "2025-01-01T00:00:00.000Z",
			"uptimeSeconds": 60,
			"totalIndexed": 0,
			"networks": {
				"testnet": {
					"lastIndexedLedger": null,
					"latestLedger": null,
					"lagLedgers": null,
					"running": false,
					"reason": "indexer loop not started"
				}
			},
			"dependencies": {"railsUsable": false, "dependencies": {}, "boundMs": 900000},
			"dependency_status_bound_ms": 900000,
			"cache": {"enabled": false, "state": "disabled", "serving": false}
		}`))
	}))
	defer srv.Close()

	c := status.New(wraith.New(srv.URL))
	st, err := c.Get(context.Background())
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if st.Status != "degraded" {
		t.Errorf("Status = %q, want degraded", st.Status)
	}
	if st.Network != "testnet" {
		t.Errorf("Network = %q, want testnet", st.Network)
	}
	if st.LastIndexedLedger != nil || st.LatestLedger != nil || st.LagLedgers != nil {
		t.Errorf("ledger fields = %v/%v/%v, want all nil",
			st.LastIndexedLedger, st.LatestLedger, st.LagLedgers)
	}
	tn, ok := st.Networks["testnet"]
	if !ok {
		t.Fatal("Networks[testnet] missing")
	}
	if tn.Running {
		t.Errorf("Networks[testnet].Running = true, want false")
	}
	if tn.LastIndexedLedger != nil || tn.LatestLedger != nil || tn.LagLedgers != nil {
		t.Errorf("Networks[testnet] ledger fields = %v/%v/%v, want all nil",
			tn.LastIndexedLedger, tn.LatestLedger, tn.LagLedgers)
	}
	if tn.Reason != "indexer loop not started" {
		t.Errorf("Networks[testnet].Reason = %q, want the unstarted reason", tn.Reason)
	}
}
