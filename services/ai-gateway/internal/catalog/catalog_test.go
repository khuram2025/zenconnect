package catalog

import "testing"

func TestEmbeddedCatalog(t *testing.T) {
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	// Every route other services call has a task with a recommendation.
	for _, route := range []string{"default", "voice-fast", "chat-fast", "copilot", "translate", "call-summary", "call-insights", "qa-score", "analytics", "ivr-author", "stt-live", "stt-batch", "tts"} {
		if _, ok := c.Task(route); !ok {
			t.Errorf("no task %s", route)
		}
	}
	if id, opts, ok := c.Suggest("voice-fast", "anthropic"); !ok || id != "claude-haiku-5-5" || opts["effort"] != "low" {
		t.Errorf("suggest voice-fast/anthropic = %s %v %v", id, opts, ok)
	}
	if id, _, ok := c.Suggest("voice-fast", "openrouter"); !ok || id == "" {
		t.Errorf("openrouter has no voice-fast model")
	}
	if p := c.Prices()["openrouter/anthropic/claude-sonnet-5.5"]; p.OutputPerMTok != 10 {
		t.Errorf("price %v", p)
	}
	// Every LLM task can be served through OpenRouter (one key for everything).
	for _, task := range c.Tasks {
		if task.Kind != "llm" {
			continue
		}
		if _, _, ok := c.Suggest(task.ID, "openrouter"); !ok {
			t.Errorf("task %s has no OpenRouter model", task.ID)
		}
	}
}
