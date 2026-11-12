package replay

// similarityRatio reproduces difflib.SequenceMatcher(None, a, b).ratio() for
// strings, which is what Python's replay comparison scores with.
//
// The value is 2*M/T where M is the total size of all matching blocks and T is
// len(a)+len(b). Porting it exactly matters: the thresholds (0.9 and 0.78) sit
// close enough to real inputs that an approximate scorer would flip answers.
func similarityRatio(left, right string) float64 {
	a := []rune(left)
	b := []rune(right)
	total := len(a) + len(b)
	if total == 0 {
		return 1.0
	}
	matches := 0
	var walk func(alo, ahi, blo, bhi int)
	walk = func(alo, ahi, blo, bhi int) {
		i, j, size := longestMatch(a, b, alo, ahi, blo, bhi)
		if size == 0 {
			return
		}
		matches += size
		walk(alo, i, blo, j)
		walk(i+size, ahi, j+size, bhi)
	}
	walk(0, len(a), 0, len(b))
	return 2.0 * float64(matches) / float64(total)
}

// popularThreshold reproduces difflib's autojunk: from 200 elements on, an
// element appearing more than n/100+1 times is dropped from the index.
//
// This is not a micro-optimisation. Pruning popular elements makes two inputs
// that share a long repeated run score near zero instead of near one, so
// skipping it flips replay decisions for long repetitive requests.
func popularThreshold(n int) (int, bool) {
	if n < 200 {
		return 0, false
	}
	return n/100 + 1, true
}

// longestMatch is difflib's find_longest_match: it finds the earliest longest
// block, then extends it over equal neighbours on both sides.
//
// The index is built from the whole of b, not just b[blo:bhi], because difflib
// computes popularity over the full right operand once.
func longestMatch(a, b []rune, alo, ahi, blo, bhi int) (besti, bestj, bestsize int) {
	besti, bestj, bestsize = alo, blo, 0
	// b2j: character -> positions in b, ascending.
	b2j := make(map[rune][]int, len(b))
	for j := 0; j < len(b); j++ {
		b2j[b[j]] = append(b2j[b[j]], j)
	}
	if limit, pruning := popularThreshold(len(b)); pruning {
		for ch, positions := range b2j {
			if len(positions) > limit {
				delete(b2j, ch)
			}
		}
	}
	j2len := make(map[int]int)
	for i := alo; i < ahi; i++ {
		newj2len := make(map[int]int)
		for _, j := range b2j[a[i]] {
			if j < blo || j >= bhi {
				continue
			}
			k := j2len[j-1] + 1
			newj2len[j] = k
			if k > bestsize {
				besti, bestj, bestsize = i-k+1, j-k+1, k
			}
		}
		j2len = newj2len
	}

	for besti > alo && bestj > blo && a[besti-1] == b[bestj-1] {
		besti, bestj, bestsize = besti-1, bestj-1, bestsize+1
	}
	for besti+bestsize < ahi && bestj+bestsize < bhi && a[besti+bestsize] == b[bestj+bestsize] {
		bestsize++
	}
	return besti, bestj, bestsize
}
