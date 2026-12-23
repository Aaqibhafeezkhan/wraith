package webhooks_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Miracle656/wraith/clients/go/webhooks"
	"github.com/Miracle656/wraith/clients/go/wraith"
)

func TestList(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/webhooks" {
			t.Errorf("path = %q", r.URL.Path)
		}
		w.Header().Set("content-type", "application/json")
		// Real API shape: filter is null when not set.
		_, _ = w.Write([]byte(`{"subscriptions":[{"id":1,"url":"https://example.com/hook","filter":null,"active":true,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}]}`))
	}))
	defer srv.Close()

	c := webhooks.New(wraith.New(srv.URL))
	list, err := c.List(context.Background())
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(list.Subscriptions) != 1 || list.Subscriptions[0].ID != 1 || !list.Subscriptions[0].Active {
		t.Errorf("unexpected list: %+v", list)
	}
	if list.Subscriptions[0].Filter != nil {
		t.Errorf("filter = %v, want nil", list.Subscriptions[0].Filter)
	}
}

// TestListWithFilter verifies that a subscription whose filter field is an
// object (not null) decodes into a *WebhookFilter correctly. The old *string
// type could not decode this and returned an error on every real server.
func TestListWithFilter(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		// Real API: filter is an object whose contract/from/to/min_amount
		// fields are all optional strings; min_amount is a string, not a
		// number. First subscription sets a subset, second sets all four.
		_, _ = w.Write([]byte(`{"subscriptions":[
			{"id":2,"url":"https://example.com/hook","filter":{"contract":"CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC","min_amount":"1000000"},"active":true,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"},
			{"id":3,"url":"https://example.com/hook","filter":{"contract":"CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC","from":"GDWCO35QUYQLGO6P7OLW4BZWNMMGGUWNPLRVPLCBVG7YNVDZKUDIW4KN","to":"GCXOO7OIJZ2HEOZODLOEISNVO6CBPK4PISRJCZYRFT37H7XGHDLB3C7O","min_amount":"500"},"active":false,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-02T00:00:00.000Z"}
		]}`))
	}))
	defer srv.Close()

	c := webhooks.New(wraith.New(srv.URL))
	list, err := c.List(context.Background())
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(list.Subscriptions) != 2 {
		t.Fatalf("want 2 subscriptions, got %d", len(list.Subscriptions))
	}
	f := list.Subscriptions[0].Filter
	if f == nil {
		t.Fatal("filter = nil, want object")
	}
	if f.Contract == nil || *f.Contract != "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" {
		t.Errorf("filter.contract = %v, want the contract id", f.Contract)
	}
	if f.MinAmount == nil || *f.MinAmount != "1000000" {
		t.Errorf("filter.min_amount = %v, want 1000000", f.MinAmount)
	}
	if f.From != nil || f.To != nil {
		t.Errorf("unexpected filter fields set: from=%v to=%v", f.From, f.To)
	}

	full := list.Subscriptions[1].Filter
	if full == nil {
		t.Fatal("full filter = nil, want object")
	}
	if full.Contract == nil || *full.Contract != "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" {
		t.Errorf("full filter.contract = %v, want the contract id", full.Contract)
	}
	if full.From == nil || *full.From != "GDWCO35QUYQLGO6P7OLW4BZWNMMGGUWNPLRVPLCBVG7YNVDZKUDIW4KN" {
		t.Errorf("full filter.from = %v, want the from address", full.From)
	}
	if full.To == nil || *full.To != "GCXOO7OIJZ2HEOZODLOEISNVO6CBPK4PISRJCZYRFT37H7XGHDLB3C7O" {
		t.Errorf("full filter.to = %v, want the to address", full.To)
	}
	if full.MinAmount == nil || *full.MinAmount != "500" {
		t.Errorf("full filter.min_amount = %v, want 500", full.MinAmount)
	}
}

func TestDeliveries(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/webhooks/7/deliveries" {
			t.Errorf("path = %q", r.URL.Path)
		}
		if r.URL.Query().Get("status") != "failed" {
			t.Errorf("status = %q, want failed", r.URL.Query().Get("status"))
		}
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"total":1,"limit":50,"offset":0,
			"deliveries":[{"id":9,"eventId":"e","status":"failed","attempts":3,
			"lastStatusCode":500,"lastError":"boom","nextRetryAt":null,"deliveredAt":null,"createdAt":"2026-01-01T00:00:00.000Z"}]}`))
	}))
	defer srv.Close()

	c := webhooks.New(wraith.New(srv.URL))
	list, err := c.Deliveries(context.Background(), 7, &webhooks.DeliveriesParams{Status: "failed"})
	if err != nil {
		t.Fatalf("Deliveries: %v", err)
	}
	if len(list.Deliveries) != 1 || list.Deliveries[0].Status != "failed" || list.Deliveries[0].Attempts != 3 {
		t.Fatalf("unexpected deliveries: %+v", list)
	}
	if list.Deliveries[0].LastStatusCode == nil || *list.Deliveries[0].LastStatusCode != 500 {
		t.Errorf("lastStatusCode = %v, want 500", list.Deliveries[0].LastStatusCode)
	}
}

func TestWithSecret(t *testing.T) {
	var got []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = append(got, r.Header.Get("Authorization"))
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"subscriptions":[],"deliveries":[]}`))
	}))
	defer srv.Close()

	ctx := context.Background()
	plain := webhooks.New(wraith.New(srv.URL))
	own := plain.WithSecret("clé 密\n")

	if _, err := own.List(ctx); err != nil {
		t.Fatalf("List: %v", err)
	}
	if _, err := own.Deliveries(ctx, 7, nil); err != nil {
		t.Fatalf("Deliveries: %v", err)
	}
	// The client it came from keeps sending no secret.
	if _, err := plain.List(ctx); err != nil {
		t.Fatalf("List: %v", err)
	}
	if _, err := plain.WithSecret("  ").List(ctx); err != nil {
		t.Fatalf("List: %v", err)
	}

	want := []string{"Bearer clé 密", "Bearer clé 密", "", ""}
	if len(got) != len(want) {
		t.Fatalf("requests = %d, want %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("request %d: Authorization = %q, want %q", i, got[i], want[i])
		}
	}
}
