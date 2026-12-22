package wraith

import (
	"net/url"
	"strconv"
	"strings"
)

// AddString sets key=val on q when val is non-empty.
func AddString(q url.Values, key, val string) {
	if val != "" {
		q.Set(key, val)
	}
}

// AddInt sets key=*val on q when val is non-nil. Pointers distinguish "unset"
// from a meaningful zero (e.g. offset=0).
func AddInt(q url.Values, key string, val *int) {
	if val != nil {
		q.Set(key, strconv.Itoa(*val))
	}
}

// AddStrings sets key to the values joined with commas, as one entry:
// eventType=transfer,mint. The API reads a list that way. For a repeated key
// (eventType=transfer&eventType=mint) it keeps only the first value, so
// sending one entry per value would drop the rest without an error.
//
// Empty strings are left out, and nothing is set when no value remains. The
// comma is sent as %2C, which the server decodes before it splits the list.
func AddStrings(q url.Values, key string, vals []string) {
	kept := make([]string, 0, len(vals))
	for _, v := range vals {
		if v != "" {
			kept = append(kept, v)
		}
	}
	if len(kept) > 0 {
		q.Set(key, strings.Join(kept, ","))
	}
}

// IntPtr is a convenience for setting optional int params: Limit: wraith.IntPtr(50).
func IntPtr(v int) *int { return &v }
