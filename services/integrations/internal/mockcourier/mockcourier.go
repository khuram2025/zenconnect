// Package mockcourier is a stand-in courier and payments REST service with synthetic data, for trying
// and testing no-code REST actions (build plan P3-10) without any outside account. It answers:
//
//	GET  /v1/shipments/{tracking}         Bearer token; 404 for an unknown number
//	POST /v1/payment-links                X-Api-Key; honours Idempotency-Key
//	GET  /v1/slots?date=YYYY-MM-DD        no auth; free delivery slots that day
//	POST /mock/outage {"down":true,"status":503}   simulate the system being down (status 0: drop connections)
//	GET  /mock/stats                       requests seen, payment links created
//
// Nothing here is real: tracking numbers, names and amounts are made up.
package mockcourier

import (
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Defaults for the demo credentials (synthetic, not secrets).
const (
	DefaultToken  = "courier-demo"
	DefaultAPIKey = "payments-demo"
)

// Service is the mock. Zero value is not usable; call New.
type Service struct {
	Token, APIKey string

	mu        sync.Mutex
	down      bool
	downCode  int
	requests  int
	links     map[string]map[string]any // by idempotency key
	linkCount int
}

// New returns a mock with the demo credentials.
func New() *Service {
	return &Service{Token: DefaultToken, APIKey: DefaultAPIKey, links: map[string]map[string]any{}}
}

var shipments = map[string]map[string]any{}

func init() {
	statuses := []string{"in_transit", "out_for_delivery", "delivered", "held_at_depot", "label_created"}
	cities := []string{"Riyadh", "Jeddah", "Dubai", "Doha", "Manama"}
	base := time.Date(2026, 12, 18, 0, 0, 0, 0, time.UTC)
	for i := 0; i < 10; i++ {
		id := fmt.Sprintf("ZC%06d", 100001+i)
		shipments[id] = map[string]any{
			"tracking_number": id,
			"status":          statuses[i%len(statuses)],
			"eta":             base.AddDate(0, 0, i%4).Format("2006-01-02"),
			"last_scan":       map[string]any{"city": cities[i%len(cities)], "at": base.Add(-time.Duration(i+2) * time.Hour).Format(time.RFC3339)},
			"recipient":       map[string]any{"name": []string{"Northwind Traders", "Acme Corp", "Globex"}[i%3], "phone": fmt.Sprintf("+99955501%02d", i)},
			"pieces":          1 + i%3,
		}
	}
}

var reTracking = regexp.MustCompile(`^/v1/shipments/([A-Za-z0-9-]{1,40})$`)

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// ServeHTTP implements http.Handler.
func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/mock/") {
		s.admin(w, r)
		return
	}
	s.mu.Lock()
	s.requests++
	down, code := s.down, s.downCode
	s.mu.Unlock()
	if down {
		if code == 0 {
			if hj, ok := w.(http.Hijacker); ok {
				if c, _, err := hj.Hijack(); err == nil {
					_ = c.Close()
					return
				}
			}
			code = 503
		}
		w.Header().Set("Retry-After", "1")
		writeJSON(w, code, map[string]any{"error": "service unavailable"})
		return
	}
	switch {
	case r.Method == http.MethodGet && reTracking.MatchString(r.URL.Path):
		if r.Header.Get("Authorization") != "Bearer "+s.Token {
			writeJSON(w, 401, map[string]any{"error": "unauthorized"})
			return
		}
		id := strings.ToUpper(reTracking.FindStringSubmatch(r.URL.Path)[1])
		sh, ok := shipments[id]
		if !ok {
			writeJSON(w, 404, map[string]any{"error": "no such shipment"})
			return
		}
		writeJSON(w, 200, map[string]any{"shipment": sh})
	case r.Method == http.MethodPost && r.URL.Path == "/v1/payment-links":
		if r.Header.Get("X-Api-Key") != s.APIKey {
			writeJSON(w, 401, map[string]any{"error": "unauthorized"})
			return
		}
		var in struct {
			Amount    float64 `json:"amount"`
			Currency  string  `json:"currency"`
			Reference string  `json:"reference"`
			Phone     string  `json:"customer_phone"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&in); err != nil || in.Amount <= 0 || len(in.Currency) != 3 {
			writeJSON(w, 422, map[string]any{"error": "amount and a 3-letter currency are required"})
			return
		}
		key := r.Header.Get("Idempotency-Key")
		s.mu.Lock()
		defer s.mu.Unlock()
		if l, ok := s.links[key]; ok && key != "" {
			writeJSON(w, 200, map[string]any{"payment_link": l})
			return
		}
		s.linkCount++
		l := map[string]any{"id": fmt.Sprintf("PL-%05d", s.linkCount), "url": fmt.Sprintf("https://pay.example.invalid/l/PL-%05d", s.linkCount),
			"amount": in.Amount, "currency": strings.ToUpper(in.Currency), "reference": in.Reference, "status": "open"}
		if key != "" {
			s.links[key] = l
		}
		writeJSON(w, 201, map[string]any{"payment_link": l})
	case r.Method == http.MethodGet && r.URL.Path == "/v1/slots":
		d, err := time.Parse("2006-01-02", r.URL.Query().Get("date"))
		if err != nil {
			writeJSON(w, 400, map[string]any{"error": "date=YYYY-MM-DD"})
			return
		}
		slots := []map[string]any{}
		for h := 9; h < 17; h += 2 {
			if (d.Day()+h)%3 != 0 {
				slots = append(slots, map[string]any{"start": d.Add(time.Duration(h) * time.Hour).Format(time.RFC3339), "minutes": 120})
			}
		}
		writeJSON(w, 200, map[string]any{"date": d.Format("2006-01-02"), "slots": slots, "count": len(slots)})
	default:
		writeJSON(w, 404, map[string]any{"error": "not found"})
	}
}

func (s *Service) admin(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/mock/outage":
		var in struct {
			Down   bool `json:"down"`
			Status *int `json:"status"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&in)
		s.mu.Lock()
		s.down, s.downCode = in.Down, 503
		if in.Status != nil {
			s.downCode = *in.Status
		}
		s.mu.Unlock()
		writeJSON(w, 200, map[string]any{"down": in.Down})
	case r.Method == http.MethodGet && r.URL.Path == "/mock/stats":
		s.mu.Lock()
		defer s.mu.Unlock()
		writeJSON(w, 200, map[string]any{"requests": s.requests, "payment_links": s.linkCount, "down": s.down})
	default:
		writeJSON(w, 404, map[string]any{"error": "not found"})
	}
}
