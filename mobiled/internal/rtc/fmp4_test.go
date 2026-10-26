package rtc

import (
	"encoding/binary"
	"testing"
	"time"
)

// sps 用真实 scrcpy 输出的那段：profile=0x64(High) level=0x20(3.2)。
var (
	testSPS = []byte{0x67, 0x64, 0x00, 0x20, 0xac, 0x1a, 0xd4, 0x12}
	testPPS = []byte{0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0}
)

func TestCodecStringFromSPS(t *testing.T) {
	// 硬编码 Baseline 会被 MSE 拒绝，而报错只有"播放失败"。
	if got := CodecString(testSPS); got != "avc1.640020" {
		t.Fatalf("codec 串应该从 SPS 算出来: %s", got)
	}
}

func TestMoofDataOffsetPointsIntoMdat(t *testing.T) {
	m := NewFMP4Muxer()
	m.Init(testSPS, testPPS, 640, 480)

	for _, keyframe := range []bool{true, false} {
		moof := m.Write([]byte{1, 2, 3, 4}, keyframe, 33*time.Millisecond)
		// Write 返回 moof + mdat 头 + 载荷。
		moofLen := int(binary.BigEndian.Uint32(moof[0:4]))

		// 递归找 trun：它在 moof > traf > trun 这一层，平铺遍历找不到。
		var trunAt int
		var walk func(base, end int) bool
		walk = func(base, end int) bool {
			pos := base
			for pos+8 <= end {
				size := int(binary.BigEndian.Uint32(moof[pos : pos+4]))
				name := string(moof[pos+4 : pos+8])
				if size < 8 || pos+size > end {
					t.Fatalf("box 越界: %s size=%d", name, size)
				}
				if name == "trun" {
					trunAt = pos
					return true
				}
				if name == "moof" || name == "traf" {
					if walk(pos+8, pos+size) {
						return true
					}
				}
				pos += size
			}
			return false
		}
		if !walk(0, moofLen) {
			t.Fatal("moof 里没有 trun")
		}
		flags := binary.BigEndian.Uint32(moof[trunAt+8 : trunAt+12])
		dataOffset := binary.BigEndian.Uint32(moof[trunAt+16 : trunAt+20])

		// data_offset 必须正好落在 mdat 的载荷起点（相对 moof 起点）。
		if int(dataOffset) != moofLen+8 {
			t.Fatalf("keyframe=%v flags=%x data_offset=%d 应为 %d（moof=%d）",
				keyframe, flags, dataOffset, moofLen+8, moofLen)
		}
	}
}

func TestAnnexBToAVCC(t *testing.T) {
	// 两个 NAL：0x65(IDR) 和 0x41(非 IDR)，4 字节起始码。
	in := []byte{0, 0, 0, 1, 0x65, 0xAA, 0xBB, 0, 0, 0, 1, 0x41, 0xCC}
	out := annexBToAVCC(in)
	if len(out) != 4+3+4+2 {
		t.Fatalf("长度不对: %d", len(out))
	}
	if binary.BigEndian.Uint32(out[0:4]) != 3 || out[4] != 0x65 {
		t.Fatalf("第一个 NAL 不对: %x", out[:7])
	}
	if binary.BigEndian.Uint32(out[7:11]) != 2 || out[11] != 0x41 {
		t.Fatalf("第二个 NAL 不对: %x", out[7:])
	}
}

func TestSplitParameterSets(t *testing.T) {
	config := append(append(append([]byte{0, 0, 0, 1}, testSPS...), 0, 0, 0, 1), testPPS...)
	sps, pps := SplitParameterSets(config)
	if string(sps) != string(testSPS) {
		t.Fatalf("SPS 不对: %x", sps)
	}
	if string(pps) != string(testPPS) {
		t.Fatalf("PPS 不对: %x", pps)
	}
}
