// Package webhooks is the Wraith client for webhook subscription endpoints.
package webhooks

import (
	"context"
	"net/url"
	"strconv"
	"strings"

	"github.com/Miracle656/wraith/clients/go/wraith"
)

// Client accesses the /webhooks endpoints.
type Client struct {
	c *wraith.Client
}

// New returns a webhooks client backed by a shared *wraith.Client.
func New(c *wraith.Client) *Client { return &Client{c: c} }

// WithSecret returns a copy of the client that proves a subscription is yours:
// it sends the secret the subscription was created with as a bearer token. The
// API asks for it on every webhook call except creating one. White space around
// the secret is left out.
func (w *Client) WithSecret(secret string) *Client {
	secret = strings.TrimSpace(secret)
	if secret == "" {
		return w
	}
	return &Client{c: w.c.With(wraith.WithHeader("Authorization", "Bearer "+secret))}
}

// WebhookFilter mirrors the filter object in webhookFilterSchema.
// All fields are optional; a nil pointer means the field was absent.
// The whole Filter on a Subscription is *WebhookFilter — nil means no filter.
type WebhookFilter struct {
	Contract  *string `json:"contract,omitempty"`
	From      *string `json:"from,omitempty"`
	To        *string `json:"to,omitempty"`
	MinAmount *string `json:"min_amount,omitempty"`
}

// Subscription is a registered webhook subscription.
type Subscription struct {
	ID        int64          `json:"id"`
	URL       string         `json:"url"`
	Filter    *WebhookFilter `json:"filter"`
	Active    bool           `json:"active"`
	CreatedAt string         `json:"createdAt"`
	UpdatedAt string         `json:"updatedAt"`
}

// SubscriptionList is the /webhooks response.
type SubscriptionList struct {
	Subscriptions []Subscription `json:"subscriptions"`
}

// Delivery is one webhook delivery attempt record.
type Delivery struct {
	ID             int64   `json:"id"`
	EventID        string  `json:"eventId"`
	Status         string  `json:"status"`
	Attempts       int     `json:"attempts"`
	LastStatusCode *int    `json:"lastStatusCode"`
	LastError      *string `json:"lastError"`
	NextRetryAt    *string `json:"nextRetryAt"`
	DeliveredAt    *string `json:"deliveredAt"`
	CreatedAt      string  `json:"createdAt"`
}

// DeliveryList is the /webhooks/{id}/deliveries response.
type DeliveryList struct {
	Deliveries []Delivery `json:"deliveries"`
	Total      int        `json:"total"`
	Limit      int        `json:"limit"`
	Offset     int        `json:"offset"`
}

// DeliveriesParams are the optional filters for Deliveries.
type DeliveriesParams struct {
	Status string
	Limit  *int
	Offset *int
}

func (p *DeliveriesParams) query() url.Values {
	q := url.Values{}
	if p == nil {
		return q
	}
	wraith.AddString(q, "status", p.Status)
	wraith.AddInt(q, "limit", p.Limit)
	wraith.AddInt(q, "offset", p.Offset)
	return q
}

// List returns the webhook subscriptions created with the secret given to
// WithSecret (GET /webhooks). An operator can give the operator token of the
// deployment instead, to list all of them.
func (w *Client) List(ctx context.Context) (*SubscriptionList, error) {
	var list SubscriptionList
	if err := w.c.Get(ctx, "/webhooks", nil, &list); err != nil {
		return nil, err
	}
	return &list, nil
}

// Deliveries returns a webhook's delivery log (GET /webhooks/{id}/deliveries).
// It needs the secret of that subscription; see WithSecret.
func (w *Client) Deliveries(ctx context.Context, id int64, params *DeliveriesParams) (*DeliveryList, error) {
	var list DeliveryList
	path := "/webhooks/" + strconv.FormatInt(id, 10) + "/deliveries"
	if err := w.c.Get(ctx, path, params.query(), &list); err != nil {
		return nil, err
	}
	return &list, nil
}
