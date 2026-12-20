package webhooks

import (
	"context"

	"github.com/khuram2025/zenconnect/services/integrations/internal/netguard"
)

func withPlain(ctx context.Context, url string) context.Context { return netguard.WithPlain(ctx, url) }
