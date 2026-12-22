// Command accuracy measures speech recognition, suggested answers and call summaries on Arabic dialects and
// English with the product's own code (docs/accuracy.md). It uses openly licensed, synthetic or volunteers'
// recordings; never point it at customers' recordings.
//
//	accuracy fleurs -lang ar_eg -dir clips/fleurs-ar     openly licensed recordings (1.5 GB is read, 170 MB kept)
//	accuracy voices -dir clips/voices                    the test calls read by computer voices (OPENROUTER_API_KEY)
//	accuracy sheets -dir clips/volunteers                reading sheets for native speakers
//	accuracy run -clips clips/fleurs-ar,clips/voices -out results [-gateway URL -signing-key FILE -db URL]
//
// cmd/accuracy/run.sh starts what "run" needs on this machine and runs it.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/accuracy"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/engine"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

const openRouterBase = "https://openrouter.ai/api/v1"

func main() {
	if len(os.Args) < 2 {
		fail(fmt.Errorf("usage: accuracy fleurs|voices|sheets|run [flags]"))
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	cmds := map[string]func(context.Context, []string) error{"fleurs": fleurs, "voices": voices, "sheets": sheets, "run": run}
	cmd := cmds[os.Args[1]]
	if cmd == nil {
		fail(fmt.Errorf("unknown command %q", os.Args[1]))
	}
	if err := cmd(ctx, os.Args[2:]); err != nil {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "accuracy:", err)
	os.Exit(1)
}

func fleurs(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("fleurs", flag.ExitOnError)
	lang := fs.String("lang", "ar_eg", "ar_eg or en_us")
	dir := fs.String("dir", "", "where to put the recordings")
	from := fs.String("from", "", "a downloaded .tar.gz instead of Google's server")
	_ = fs.Parse(args)
	if *dir == "" {
		return fmt.Errorf("fleurs: -dir is needed")
	}
	n, err := accuracy.FetchFLEURS(ctx, *lang, *from, *dir)
	if err == nil {
		fmt.Printf("%d recordings in %s (FLEURS, CC BY 4.0, Google)\n", n, *dir)
	}
	return err
}

func voices(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("voices", flag.ExitOnError)
	dir := fs.String("dir", "", "where to put the recordings")
	model := fs.String("model", "openai/gpt-4o-mini-tts-2025-12-15", "OpenRouter text-to-speech model that follows instructions")
	agent := fs.String("agent-voice", "coral", "voice of the agent")
	customer := fs.String("customer-voice", "ash", "voice of the customer")
	_ = fs.Parse(args)
	key := os.Getenv("OPENROUTER_API_KEY")
	if *dir == "" || key == "" {
		return fmt.Errorf("voices: -dir and OPENROUTER_API_KEY are needed")
	}
	calls, err := accuracy.Calls()
	if err != nil {
		return err
	}
	n, err := accuracy.Voices(ctx, openRouterBase, key, *model, *agent, *customer, *dir, calls)
	if err == nil {
		fmt.Printf("%d synthetic recordings in %s\n", n, *dir)
	}
	return err
}

func sheets(_ context.Context, args []string) error {
	fs := flag.NewFlagSet("sheets", flag.ExitOnError)
	dir := fs.String("dir", "", "where to put the sheets")
	_ = fs.Parse(args)
	if *dir == "" {
		return fmt.Errorf("sheets: -dir is needed")
	}
	calls, err := accuracy.Calls()
	if err != nil {
		return err
	}
	return accuracy.Sheets(*dir, calls)
}

func run(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("run", flag.ExitOnError)
	clipDirs := fs.String("clips", "", "folders with recordings, separated by commas; empty: no speech test")
	limit := fs.Int("limit", 0, "at most this many recordings per folder (0: all)")
	out := fs.String("out", "accuracy-results", "folder for report.md and results.json")
	gwURL := fs.String("gateway", "", "ai-gateway for answers and summaries; empty: no summary test, and answers without a model")
	keyFile := fs.String("signing-key", "", "key file for the gateway's service tokens")
	kid := fs.String("kid", "dev", "id of that key")
	tenant := fs.String("tenant", "", "test company at the gateway and in the database")
	db := fs.String("db", "", "throwaway database for the help articles; empty: no answer test")
	speechFrom := fs.String("speech", "openrouter", "openrouter (OPENROUTER_API_KEY) or gateway (the company's choice for recordings)")
	_ = fs.Parse(args)

	res := accuracy.Run{At: time.Now(), ReplyBudgetMS: engine.ReplyBudget.Milliseconds()}
	var gw *gateway.Client
	if *gwURL != "" {
		tok, err := gateway.SigningKey(*keyFile, *kid)
		if err != nil {
			return err
		}
		gw = &gateway.Client{BaseURL: *gwURL, Token: tok}
		if res.TextModels, err = accuracy.CheckModel(ctx, gw, *tenant, "copilot", "call-summary"); err != nil {
			return err
		}
	}
	calls, err := accuracy.Calls()
	if err != nil {
		return err
	}

	var heard map[string]string
	if *clipDirs != "" {
		target := speech.Target{Provider: "openrouter", Model: "openai/whisper-large-v3", BaseURL: openRouterBase, Locality: "cloud", APIKey: os.Getenv("OPENROUTER_API_KEY")}
		if *speechFrom == "gateway" {
			ts, err := gw.SpeechTargets(ctx, *tenant, "stt-batch")
			if err != nil {
				return err
			}
			if len(ts) == 0 {
				return fmt.Errorf("the gateway has no speech model for recordings")
			}
			target = ts[0]
		}
		rec, err := speech.FromTarget(target, nil)
		if err != nil {
			return fmt.Errorf("%w (is OPENROUTER_API_KEY set?)", err)
		}
		res.SpeechModel = target.Provider + ", " + target.Model
		var clips []accuracy.Clip
		for _, dir := range strings.Split(*clipDirs, ",") {
			cs, err := accuracy.Clips(dir)
			if err != nil {
				return err
			}
			if *limit > 0 && len(cs) > *limit {
				cs = cs[:*limit]
			}
			clips = append(clips, cs...)
		}
		res.Speech, err = accuracy.Speech(ctx, rec, *tenant, clips, store.DefaultSettings().Languages, func(done, all int) {
			if done%50 == 0 || done == all {
				fmt.Printf("speech: %d of %d\n", done, all)
			}
		})
		if err != nil {
			return err
		}
		heard = map[string]string{}
		for _, s := range res.Speech {
			if s.Quality == accuracy.Phone && s.Failed == "" {
				heard[s.Clip.ID] = s.Text
			}
		}
	}

	if gw != nil {
		// Give the model time, so that a slow line to it does not count as a wrong answer; the report says how
		// many replies would have been too late on a live call.
		engine.ReplyBudget = 9 * time.Second
		res.Summaries = accuracy.Summaries(ctx, gw, *tenant, calls, nil)
		if len(heard) > 0 {
			res.Summaries = slices.Concat(res.Summaries, accuracy.Summaries(ctx, gw, *tenant, calls, heard))
		}
	}
	if *db != "" {
		st, err := store.Open(ctx, *db)
		if err != nil {
			return err
		}
		keyOf, err := accuracy.LoadKnowledge(ctx, st, *tenant)
		if err != nil {
			return err
		}
		qs, err := accuracy.Questions()
		if err != nil {
			return err
		}
		res.Answers = accuracy.Answers(ctx, st, gw, *tenant, qs, keyOf)
	}

	if err := os.MkdirAll(*out, 0o755); err != nil {
		return err
	}
	j, err := json.MarshalIndent(res, "", " ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(*out, "results.json"), j, 0o644); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(*out, "report.md"), []byte(res.Markdown()), 0o644); err != nil {
		return err
	}
	fmt.Println("wrote", filepath.Join(*out, "report.md"))
	return ctx.Err()
}
