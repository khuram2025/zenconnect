package engine

import (
	"strings"
	"sync"
	"time"
)

// ttlCache is a small map with expiry and a size cap.
type ttlCache[V any] struct {
	mu  sync.Mutex
	cap int
	m   map[string]ttlEntry[V]
}

type ttlEntry[V any] struct {
	v   V
	exp time.Time
}

func newTTLCache[V any](capacity int) *ttlCache[V] {
	return &ttlCache[V]{cap: capacity, m: map[string]ttlEntry[V]{}}
}

func (c *ttlCache[V]) get(k string, now time.Time) (V, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.m[k]
	if !ok || now.After(e.exp) {
		var zero V
		return zero, false
	}
	return e.v, true
}

func (c *ttlCache[V]) put(k string, v V, exp time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.m) >= c.cap {
		now := time.Now()
		for key, e := range c.m {
			if now.After(e.exp) {
				delete(c.m, key)
			}
		}
		// Still full: drop the entries closest to expiry.
		for key, e := range c.m {
			if len(c.m) < c.cap*9/10 {
				break
			}
			if e.exp.Before(exp) {
				delete(c.m, key)
			}
		}
	}
	c.m[k] = ttlEntry[V]{v, exp}
}

func (c *ttlCache[V]) del(k string) {
	c.mu.Lock()
	delete(c.m, k)
	c.mu.Unlock()
}

// delPrefix drops every entry whose key starts with prefix.
func (c *ttlCache[V]) delPrefix(prefix string) {
	c.mu.Lock()
	for k := range c.m {
		if strings.HasPrefix(k, prefix) {
			delete(c.m, k)
		}
	}
	c.mu.Unlock()
}
