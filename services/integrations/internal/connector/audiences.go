package connector

import "context"

// Campaign audiences from business systems (build plan P4-10): a connector that can list customers for an
// outbound campaign (a CRM list view, "orders overdue", "open cases") declares CapAudiences and implements
// AudienceSource. The dialer imports the members; do-not-call numbers are removed there.

// CapAudiences: the connector offers customer lists for campaigns.
const CapAudiences Capability = "audiences"

// MaxAudience is the most members one audience returns (one campaign launch takes at most 50,000).
const MaxAudience = 50000

// AudienceSource lists a system's customer lists and their members.
type AudienceSource interface {
	// Audiences returns the lists a campaign can be built from.
	Audiences(ctx context.Context) ([]Audience, error)
	// AudienceMembers returns up to limit members of one list and how many it has in all (total >= len).
	// Members without a phone number are left out and counted in noPhone. ErrRecordNotFound: no such list.
	AudienceMembers(ctx context.Context, id string, limit int) (members []AudienceMember, total, noPhone int, err error)
}

// Audience is one list.
type Audience struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	// Size is the number of members when the system knows it cheaply, else nil.
	Size *int `json:"size,omitempty"`
}

// AudienceMember is one customer of a list. Fields are shown to the agent and the AI agent during the call
// (at most 30, short text).
type AudienceMember struct {
	Phone       string            `json:"phone"`
	Name        string            `json:"name,omitempty"`
	ExternalRef string            `json:"external_ref,omitempty"`
	Fields      map[string]string `json:"fields,omitempty"`
}
