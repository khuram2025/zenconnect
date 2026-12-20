package salesforce

import (
	"context"
	"errors"
	"net/url"
	"regexp"
	"strings"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

// Campaign audiences (build plan P4-10): the Contact and Lead list views the integration user can see. A list
// view's own filter and order are kept (its describe gives the SOQL); the select list is replaced by the fields
// a campaign needs. Not verified against a real org yet (synthetic tests only).

var (
	listViewRe   = regexp.MustCompile(`^00B[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$`)
	audienceObjs = []string{"Contact", "Lead"}
	fromRe       = regexp.MustCompile(`(?i)\sFROM\s+(Contact|Lead)\b`)
	limitRe      = regexp.MustCompile(`(?i)\sLIMIT\s+\d+\s*$`)
)

type listViews struct {
	ListViews []struct {
		ID             string `json:"id"`
		Label          string `json:"label"`
		SOQLCompatible bool   `json:"soqlCompatible"`
	} `json:"listviews"`
}

func (c *Conn) Audiences(ctx context.Context) ([]connector.Audience, error) {
	out := []connector.Audience{}
	for _, obj := range audienceObjs {
		var lv listViews
		if err := c.api(ctx, "GET", "/sobjects/"+obj+"/listviews", nil, nil, &lv); err != nil {
			return nil, err
		}
		for _, v := range lv.ListViews {
			if !v.SOQLCompatible || !listViewRe.MatchString(v.ID) {
				continue
			}
			out = append(out, connector.Audience{ID: obj + ":" + v.ID, Name: v.Label + " (" + obj + "s)",
				Description: "Salesforce " + strings.ToLower(obj) + " list view"})
		}
	}
	return out, nil
}

type queryPage struct {
	TotalSize      int      `json:"totalSize"`
	Done           bool     `json:"done"`
	NextRecordsURL string   `json:"nextRecordsUrl"`
	Records        []record `json:"records"`
}

func (c *Conn) AudienceMembers(ctx context.Context, aid string, limit int) ([]connector.AudienceMember, int, int, error) {
	obj, vid, ok := strings.Cut(aid, ":")
	if !ok || (obj != "Contact" && obj != "Lead") || !listViewRe.MatchString(vid) {
		return nil, 0, 0, connector.ErrRecordNotFound
	}
	var d struct {
		Query string `json:"query"`
	}
	if err := c.api(ctx, "GET", "/sobjects/"+obj+"/listviews/"+vid+"/describe", nil, nil, &d); err != nil {
		var ce *connector.Error
		if errors.As(err, &ce) && ce.Status == 404 {
			return nil, 0, 0, connector.ErrRecordNotFound
		}
		return nil, 0, 0, err
	}
	loc := fromRe.FindStringIndex(d.Query)
	if loc == nil {
		return nil, 0, 0, connector.Errf(connector.KindUpstream, "list view %s has no usable query", vid)
	}
	extra := ""
	if obj == "Contact" {
		extra = ", Account.Name"
	} else {
		extra = ", Company"
	}
	soql := "SELECT Id, Name, Phone, MobilePhone" + extra + limitRe.ReplaceAllString(d.Query[loc[0]:], "")
	limit = min(max(limit, 0), connector.MaxAudience)
	members := []connector.AudienceMember{}
	total, noPhone := 0, 0
	var page queryPage
	if err := c.api(ctx, "GET", "/query/", url.Values{"q": {soql}}, nil, &page); err != nil {
		return nil, 0, 0, err
	}
	total = page.TotalSize
	for {
		for _, r := range page.Records {
			if len(members) >= limit {
				break
			}
			ph := firstNonEmpty(r.Phone, r.MobilePhone)
			if ph == "" {
				noPhone++
				continue
			}
			f := map[string]string{"Salesforce " + strings.ToLower(obj): r.ID}
			if r.Account != nil && r.Account.Name != "" {
				f["Account"] = r.Account.Name
			}
			if r.Company != "" {
				f["Company"] = r.Company
			}
			members = append(members, connector.AudienceMember{Phone: ph, Name: r.Name, ExternalRef: r.ID, Fields: f})
		}
		if page.Done || page.NextRecordsURL == "" || len(members) >= limit {
			break
		}
		next := strings.TrimPrefix(page.NextRecordsURL, "/services/data/"+c.apiVersion())
		if !strings.HasPrefix(next, "/query/") {
			return nil, 0, 0, connector.Errf(connector.KindUpstream, "unexpected next page %q", page.NextRecordsURL)
		}
		page = queryPage{}
		if err := c.api(ctx, "GET", next, nil, nil, &page); err != nil {
			return nil, 0, 0, err
		}
	}
	if total < len(members) {
		total = len(members)
	}
	return members, total, noPhone, nil
}
