package qa

// Default returns the starter scorecard a tenant gets until it writes its
// own: English and Arabic phrases, rules where a rule is reliable, and AI
// questions for judgement calls.
func Default() Scorecard {
	minSent := -0.25
	return Scorecard{
		Name:        "Standard service call",
		Description: "Starter scorecard: opening, discovery, resolution, compliance and close.",
		PassPct:     80,
		Sections: []Section{
			{ID: "opening", Name: "Opening", Weight: 15, Criteria: []Criterion{
				{ID: "greeting", Label: "Greeted the customer and gave their name", Method: "phrase", WithinSeconds: 30, Weight: 1,
					Phrases: []string{"thank you for calling", "thanks for calling", "my name is", "this is", "how can i help",
						"how may i help", "شكرا لاتصالك", "معك", "معاك", "كيف اقدر اساعدك", "كيف أقدر أساعدك", "كيف يمكنني مساعدتك", "السلام عليكم"}},
			}},
			{ID: "discovery", Name: "Discovery", Weight: 25, Criteria: []Criterion{
				{ID: "understood_need", Label: "Understood and confirmed the customer's need", Method: "ai", Weight: 2,
					Question: "Did the agent ask questions to understand the customer's need and confirm it back to them?"},
				{ID: "empathy", Label: "Acknowledged the customer's situation", Method: "ai", Weight: 1, NAAllowed: true,
					Question: "When the customer described a problem or a complaint, did the agent acknowledge it in words (for example apologising or saying they understand)?",
					Guidance: "Judge the words used only. Answer na if the customer raised no problem."},
			}},
			{ID: "resolution", Name: "Resolution", Weight: 35, Criteria: []Criterion{
				{ID: "resolved_or_next_step", Label: "Resolved the issue or gave a clear next step", Method: "ai", Weight: 3,
					Question: "Did the agent either resolve the customer's issue or give a specific next step with a time frame?"},
				{ID: "accurate_info", Label: "Information given was consistent and complete", Method: "ai", Type: "scale", ScaleMax: 5, Weight: 2,
					Question: "Rate from 0 (wrong or contradictory) to 5 (clear, complete and consistent) the information the agent gave."},
				{ID: "no_long_silence", Label: "No dead air longer than 30 seconds", Method: "silence", MaxSilenceSeconds: 30, Weight: 1},
			}},
			{ID: "compliance", Name: "Compliance", Weight: 15, Criteria: []Criterion{
				{ID: "no_card_by_voice", Label: "Did not ask for card details by voice", Method: "phrase_absent", AutoFail: true, Weight: 1,
					Phrases: []string{"read me your card number", "tell me your card number", "what is your card number", "what's your card number",
						"give me your card number", "your cvv", "security code on the back", "اعطني رقم البطاقة", "رقم البطاقة كامل", "الرقم السري للبطاقة"}},
				{ID: "no_rude_language", Label: "No rude or dismissive language", Method: "phrase_absent", AutoFail: true, Weight: 1,
					Phrases: []string{"not my problem", "not my job", "calm down", "shut up", "whatever", "مو شغلي", "مش شغلي", "اسكت"}},
			}},
			{ID: "close", Name: "Close", Weight: 10, Criteria: []Criterion{
				{ID: "offered_more_help", Label: "Offered further help before closing", Method: "phrase", Weight: 1,
					Phrases: []string{"anything else", "is there anything", "anything more", "اي شي ثاني", "أي شيء آخر", "شي ثاني", "اي خدمة ثانية", "أي خدمة ثانية"}},
				{ID: "customer_ended_ok", Label: "Customer did not end the call upset", Method: "sentiment_end", MinSentiment: &minSent, Weight: 1, NAAllowed: true},
			}},
		},
	}
}
