package accuracy

import "math"

// Telephone turns speech recorded at any rate into what a telephone line carries: 300 to 3400 Hz, 8000 samples a
// second, A-law (G.711). Studio recordings score better than calls, so accuracy is measured on both.
func Telephone(pcm []int16, rate int) []int16 {
	res := resample(pcm, rate, 8000, 300, 3400)
	for i, s := range res {
		res[i] = alaw(s)
	}
	return res
}

// Wideband is the recording at 16000 samples a second, the best the recognizer takes.
func Wideband(pcm []int16, rate int) []int16 {
	if rate == 16000 {
		return pcm
	}
	return resample(pcm, rate, 16000, 0, min(7600, 0.475*float64(rate)))
}

// resample keeps lo to hi Hz (a band-pass made of two windowed-sinc low-passes) and reads the result at the new
// rate, between samples where needed.
func resample(pcm []int16, rate, out int, lo, hi float64) []int16 {
	const half = 64
	lo, hi = lo/float64(rate), hi/float64(rate)
	low := func(f, x float64) float64 {
		if x == 0 {
			return 2 * f
		}
		return math.Sin(2*math.Pi*f*x) / (math.Pi * x)
	}
	kernel := func(frac float64) []float64 {
		h := make([]float64, 2*half+1)
		for i := range h {
			x := float64(i-half) - frac
			h[i] = (low(hi, x) - low(lo, x)) * (0.54 + 0.46*math.Cos(math.Pi*x/(half+1)))
		}
		return h
	}
	// The offsets between the two rates repeat, so few kernels are needed.
	kernels := map[int][]float64{}
	res := make([]int16, len(pcm)*out/rate)
	for j := range res {
		at, rest := j*rate/out, j*rate%out
		h := kernels[rest]
		if h == nil {
			h = kernel(float64(rest) / float64(out))
			kernels[rest] = h
		}
		var s float64
		for i, c := range h {
			if k := at + i - half; k >= 0 && k < len(pcm) {
				s += c * float64(pcm[k])
			}
		}
		res[j] = int16(max(-32768, min(32767, math.Round(s))))
	}
	return res
}

// alaw is one sample after A-law coding and decoding.
func alaw(s int16) int16 {
	v, sign := int(s), 1
	if v < 0 {
		v, sign = -v-1, -1
	}
	v >>= 4 // 12-bit magnitude, as A-law sees it
	v = min(v, 2047)
	seg := 0
	for x := v >> 5; x > 0; x >>= 1 {
		seg++
	}
	shift := max(seg, 1)
	q := (v>>shift)<<shift + 1<<(shift-1)
	return int16(sign * min(q<<4, 32767))
}
