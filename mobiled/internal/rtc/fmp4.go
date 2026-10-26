package rtc

import (
	"encoding/binary"
	"fmt"
	"time"
)

// fMP4Muxer 把 Annex-B 的 H.264 access unit 封成 fragmented MP4。
//
// 为什么要这层：WebCodecs 只在 secure context 里可用，而开发环境常是
// `http://某内网域名`——不是 secure context，`window.VideoDecoder` 根本不存在。
// MSE（MediaSource）没有这个限制，但它只吃容器格式，不吃裸流。
//
// 只实现播放需要的子集：一个视频轨、分片输出（moof+mdat），不做多轨、
// 不做 B 帧重排、不做编辑列表——scrcpy 出来的流本来就是按解码顺序的。
type FMP4Muxer struct {
	width, height int
	sps, pps      []byte
	// timescale 固定 1000：scrcpy 的 pts 是毫秒，直接用毫秒做时基省掉一次换算。
	timescale uint32
	seq       uint32
	baseTime  uint64
	wroteInit bool
}

const fmp4Timescale = 1000

func NewFMP4Muxer() *FMP4Muxer {
	return &FMP4Muxer{timescale: fmp4Timescale}
}

// Init 生成 moov（初始化段）。拿到 SPS/PPS 之后才能调，因为 avcC 要用它们。
func (m *FMP4Muxer) Init(sps, pps []byte, width, height int) []byte {
	m.sps, m.pps = sps, pps
	m.width, m.height = width, height
	m.wroteInit = true
	return m.initSegment()
}

// Write 封一个分片（moof + mdat）。dur 是这一帧的显示时长。
func (m *FMP4Muxer) Write(sample []byte, keyframe bool, dur time.Duration) []byte {
	if !m.wroteInit {
		return nil
	}
	if dur <= 0 {
		dur = 33 * time.Millisecond
	}
	duration := uint32(dur.Milliseconds())
	if duration == 0 {
		duration = 1
	}
	m.seq++

	avcc := annexBToAVCC(sample)
	moof := m.moofSegment(uint32(len(sample)), duration, keyframe)
	out := make([]byte, 0, len(moof)+8+len(avcc))
	out = append(out, moof...)
	var header [8]byte
	binary.BigEndian.PutUint32(header[0:4], uint32(8+len(avcc)))
	header[4], header[5], header[6], header[7] = 'm', 'd', 'a', 't'
	out = append(out, header[:]...)
	out = append(out, avcc...)

	m.baseTime += uint64(duration)
	return out
}

// splitParameterSets 从 scrcpy 的 config 帧里拆出 SPS 和 PPS。
//
// config 帧是 Annex-B 的两个 NAL（SPS 在前、PPS 在后），类型写在 NAL 头低 5 位。
func SplitParameterSets(config []byte) (sps, pps []byte) {
	rest := config
	for {
		start, scLen := findStartCode(rest)
		if start < 0 {
			break
		}
		rest = rest[start+scLen:]
		next, _ := findStartCode(rest)
		var nal []byte
		if next < 0 {
			nal = rest
			rest = nil
		} else {
			nal = rest[:next]
			rest = rest[next:]
		}
		if len(nal) == 0 {
			continue
		}
		switch nal[0] & 0x1F {
		case 7:
			sps = nal
		case 8:
			pps = nal
		}
		if rest == nil {
			break
		}
	}
	return sps, pps
}

// annexBToAVCC 把起始码分隔的 NAL 转成 4 字节长度前缀。
func annexBToAVCC(data []byte) []byte {
	var out []byte
	for {
		start, scLen := findStartCode(data)
		if start < 0 {
			break
		}
		rest := data[start+scLen:]
		next, _ := findStartCode(rest)
		var nal []byte
		if next < 0 {
			nal = rest
			data = nil
		} else {
			nal = rest[:next]
			data = rest[next:]
		}
		if len(nal) == 0 {
			continue
		}
		var length [4]byte
		binary.BigEndian.PutUint32(length[:], uint32(len(nal)))
		out = append(out, length[:]...)
		out = append(out, nal...)
		if data == nil {
			break
		}
	}
	return out
}

// findStartCode 找一个 Annex-B 起始码，返回它的位置和长度（3 或 4）。
func findStartCode(data []byte) (int, int) {
	for i := 0; i+2 < len(data); i++ {
		if data[i] != 0 || data[i+1] != 0 {
			continue
		}
		if data[i+2] == 1 {
			return i, 3
		}
		if i+3 < len(data) && data[i+2] == 0 && data[i+3] == 1 {
			return i, 4
		}
	}
	return -1, 0
}

func (m *FMP4Muxer) initSegment() []byte {
	var buf []byte
	buf = append(buf, boxFTYP()...)
	buf = append(buf, m.boxMOOV()...)
	return buf
}

func boxFTYP() []byte {
	// major_brand=isom, minor=0x200, compatible: isom/iso5/avc1/mp41
	payload := []byte{
		'i', 's', 'o', 'm', 0x00, 0x00, 0x02, 0x00,
		'i', 's', 'o', 'm', 'i', 's', 'o', '5',
		'a', 'v', 'c', '1', 'm', 'p', '4', '1',
	}
	return makeBox("ftyp", payload)
}

func (m *FMP4Muxer) boxMOOV() []byte {
	avcC := buildAVCC(m.sps, m.pps)
	var trak []byte
	trak = append(trak, boxTKHD(1, m.timescale)...)
	trak = append(trak, m.boxMDIA(avcC)...)

	// mvhd v0 固定 108 字节：version/flags(4) ctime(4) mtime(4) timescale(4)
	// duration(4) rate(4) volume(2+2) reserved(8) matrix(36) pre_defined(24)
	// next_track_ID(4)。
	//
	// 少写任何一段，后面的 trak 就会被挤到错位，demuxer 报的是
	// "error reading header"——看不出是字段漏了。
	mvhd := make([]byte, 100)
	binary.BigEndian.PutUint32(mvhd[12:16], m.timescale) // timescale
	binary.BigEndian.PutUint32(mvhd[16:20], 0)           // duration（分片流不需要）
	binary.BigEndian.PutUint32(mvhd[20:24], 0x00010000)  // rate = 1.0
	binary.BigEndian.PutUint16(mvhd[24:26], 0x0100)      // volume = 1.0
	// matrix 默认单位矩阵
	binary.BigEndian.PutUint32(mvhd[36:40], 0x00010000)
	binary.BigEndian.PutUint32(mvhd[52:56], 0x00010000)
	binary.BigEndian.PutUint32(mvhd[68:72], 0x40000000)
	binary.BigEndian.PutUint32(mvhd[96:100], 2) // next_track_ID

	var moov []byte
	moov = append(moov, makeBox("mvhd", mvhd)...)
	moov = append(moov, makeBox("trak", trak)...)
	return makeBox("moov", moov)
}

func (m *FMP4Muxer) boxMDIA(avcC []byte) []byte {
	mdhd := make([]byte, 4+4+4+4+4+4+4+2+2)
	binary.BigEndian.PutUint32(mdhd[12:16], m.timescale)
	// language 默认 und（0x55C4）
	binary.BigEndian.PutUint16(mdhd[24:26], 0x55C4)

	// hdlr: version/flags(4) pre_defined(4) handler_type(4) reserved(12) name(可变)
	hdlr := make([]byte, 4+4+4+12)
	copy(hdlr[8:12], []byte("vide"))
	hdlr = append(hdlr, []byte("VideoHandler\x00")...)

	// stbl 里的表在分片流里靠 moof 描述，初始化段放空的即可，但顺序和
	// box 名称必须是规范要求的，否则 MSE 会拒绝这个描述。
	stsd := m.boxSTSD(avcC)
	var stbl []byte
	stbl = append(stbl, stsd...)
	stbl = append(stbl, makeFullBox("stts", 0, 0)...) // entry_count = 0
	stbl = append(stbl, makeFullBox("stsc", 0, 0)...)
	// stsz: version/flags + sample_size + sample_count
	stsz := makeFullBox("stsz", 0, 0)
	stsz = appendU32(stsz, 0) // sample_count
	stbl = append(stbl, stsz...)
	stbl = makeBox("stbl", stbl)

	var minf []byte
	minf = append(minf, boxVMHD()...)
	minf = append(minf, boxDINF()...)
	minf = append(minf, stbl...)
	minf = makeBox("minf", minf)

	var mdia []byte
	mdia = append(mdia, makeBox("mdhd", mdhd)...)
	mdia = append(mdia, makeBox("hdlr", hdlr)...)
	mdia = append(mdia, minf...)
	return mdia
}

func (m *FMP4Muxer) boxSTSD(avcC []byte) []byte {
	avc1 := make([]byte, 78)
	// reserved(6) data_reference_index(2)
	binary.BigEndian.PutUint16(avc1[6:8], 1)
	binary.BigEndian.PutUint16(avc1[24:26], uint16(m.width))
	binary.BigEndian.PutUint16(avc1[26:28], uint16(m.height))
	binary.BigEndian.PutUint32(avc1[32:36], 0x00480000)
	binary.BigEndian.PutUint32(avc1[36:40], 0x00480000)
	binary.BigEndian.PutUint16(avc1[40:42], 1)  // frame_count
	binary.BigEndian.PutUint16(avc1[74:76], 24) // depth
	binary.BigEndian.PutUint16(avc1[76:78], 0xFFFF)
	avc1 = append(avc1, avcC...)

	payload := append([]byte{0, 0, 0, 0}, appendU32(nil, 1)...)
	payload = append(payload, makeBox("avc1", avc1)...)
	return makeBox("stsd", payload)
}

// buildAVCC 组 AVCDecoderConfigurationRecord。
// CodecString 拼出 RFC 6381 的 codec 字符串（如 avc1.640020）。
//
// 前端 addSourceBuffer 用的就是这个值，写错会被 MSE 直接拒绝——而错误信息
// 只有一句"播放失败"，看不出是 profile 不匹配。scrcpy 默认用 High profile，
// 硬编码成 avc1.42E01E（Baseline）必然对不上。
func CodecString(sps []byte) string {
	if len(sps) < 4 {
		return "avc1.42E01E"
	}
	return fmt.Sprintf("avc1.%02X%02X%02X", sps[1], sps[2], sps[3])
}

func buildAVCC(sps, pps []byte) []byte {
	out := []byte{
		1,      // configurationVersion
		sps[1], // AVCProfileIndication
		sps[2], // profile_compatibility
		sps[3], // AVCLevelIndication
		0xFF,   // 6 bits reserved + lengthSizeMinusOne=3
		0xE1,   // 3 bits reserved + numOfSPS=1
	}
	out = appendU16(out, uint16(len(sps)))
	out = append(out, sps...)
	out = append(out, 1) // numOfPPS
	out = appendU16(out, uint16(len(pps)))
	out = append(out, pps...)
	return makeBox("avcC", out)
}

func (m *FMP4Muxer) moofSegment(sampleLen, duration uint32, keyframe bool) []byte {
	// trun: version/flags + sample_count + data_offset + [sample_flags] +
	//       sample_duration + sample_size + sample_flags
	//
	// 关键帧和非关键帧的 trun 长度不同，所以 data_offset 必须在拼完之后按
	// 真实长度回填——固定的经验值会让 demuxer 读到错位的数据，
	// Chrome 报的是 CHUNK_DEMUXER_ERROR_APPEND_FAILED，看不出是偏移错了。
	trunFlags := uint32(0x000001) // data-offset-present
	if keyframe {
		trunFlags |= 0x000004 // first_sample_flags-present 更合适，但 sample-flags 也行
	}

	trun := appendU32(nil, trunFlags)
	trun = appendU32(trun, 1) // sample_count
	trun = appendU32(trun, 0) // data_offset，稍后回填

	// sample_flags：高 4 位 sample_depends_on（2 = 不依赖别人 = I 帧），
	// bit 16 是 sample_is_non_sync_sample（1 = 非关键帧）。两者必须一致。
	var sampleFlags uint32 = 0x01010000 // depends_on=1（依赖别人）、non_sync=1
	if keyframe {
		sampleFlags = 0x02000000 // depends_on=2、non_sync=0
	}
	if keyframe {
		trun = appendU32(trun, sampleFlags) // first_sample_flags
	}
	trun = appendU32(trun, duration)
	trun = appendU32(trun, sampleLen)
	trun = appendU32(trun, sampleFlags)

	// tfhd 用 base-data-offset-present（0x000001），直接把 mdat 载荷的绝对文件
	// 偏移写进来。比 default-base-is-moof 啰嗦，但 ffmpeg 和 Chrome 的实现都
	// 无条件支持它——后者在部分版本上会忽略，报 "no tfhd was found"。
	tfhd := appendU32(nil, 0x000001) // base-data-offset-present
	tfhd = appendU32(tfhd, 1)        // track_ID
	tfhd = appendU64(tfhd, 0)        // base_data_offset，稍后回填

	tfdt := appendU32(nil, 0x01000000) // version 1
	tfdt = appendU64(tfdt, uint64(m.baseTime))

	mfhd := appendU32(nil, 0)
	mfhd = appendU32(mfhd, m.seq)

	mfhdBox := makeBox("mfhd", mfhd)
	tfhdBox := makeBox("tfhd", tfhd)
	tfdtBox := makeBox("tfdt", tfdt)
	trunBox := makeBox("trun", trun)
	trafBox := makeBox("traf", append(tfhdBox, append(tfdtBox, trunBox...)...))
	moofBox := makeBox("moof", append(mfhdBox, trafBox...))

	// base_data_offset 是 mdat 载荷在文件里的绝对偏移。但我们是流式推送，
	// 每条消息独立 append，文件偏移由前端决定——所以这里用 0 表示"相对
	// base_data_offset 之外的位置由 trun 描述"，并把 trun 的 data_offset
	// 设成 moof 全程 + mdat 头，语义就是"紧跟在 moof 后面"。
	const mdatHeader = 8
	moofLen := uint32(len(moofBox))

	// trun.data_offset 字段位置：moof 尾倒推——trun 是 moof 里最后一个 box。
	dataOffsetPos := len(moofBox) - len(trunBox) + 8 /* trun header */ + 4 /* version+flags */ + 4 /* sample_count */
	if dataOffsetPos+4 <= len(moofBox) {
		binary.BigEndian.PutUint32(moofBox[dataOffsetPos:dataOffsetPos+4], moofLen+mdatHeader)
	}
	// base_data_offset 字段位置：moof 头 + mfhd + traf 头 + tfhd 头 + version/flags + track_ID
	baseOffsetPos := 8 + len(mfhdBox) + 8 + 8 + 4 + 4
	if baseOffsetPos+8 <= len(moofBox) {
		binary.BigEndian.PutUint64(moofBox[baseOffsetPos:baseOffsetPos+8], 0)
	}
	return moofBox
}

func indexOf(haystack, needle []byte) int {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		match := true
		for j := range needle {
			if haystack[i+j] != needle[j] {
				match = false
				break
			}
		}
		if match {
			return i
		}
	}
	return -1
}

func boxTKHD(trackID uint32, timescale uint32) []byte {
	payload := make([]byte, 84)
	binary.BigEndian.PutUint32(payload[0:4], 0x00000003) // version0 + enabled/in_movie
	binary.BigEndian.PutUint32(payload[12:16], trackID)
	binary.BigEndian.PutUint32(payload[20:24], timescale)
	binary.BigEndian.PutUint32(payload[36:40], 0x00010000)
	binary.BigEndian.PutUint32(payload[40:44], 0x00010000)
	binary.BigEndian.PutUint32(payload[44:48], 0x40000000)
	// width/height 用 16.16 定点
	binary.BigEndian.PutUint32(payload[76:80], 0x00010000)
	binary.BigEndian.PutUint32(payload[80:84], 0x00010000)
	return makeBox("tkhd", payload)
}

func boxVMHD() []byte { return makeBox("vmhd", []byte{0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0}) }
func boxDINF() []byte {
	dref := append(appendU32(nil, 0), appendU32(nil, 1)...)
	dref = append(dref, makeBox("url ", []byte{0, 0, 0, 1})...)
	return makeBox("dinf", makeBox("dref", dref))
}

// makeFullBox 生成 version/flags + 单个 u32 字段的 box。
func makeFullBox(name string, version byte, value uint32) []byte {
	payload := []byte{version, 0, 0, 0}
	payload = appendU32(payload, value)
	return makeBox(name, payload)
}

func makeBox(name string, payload []byte) []byte {
	out := make([]byte, 8, 8+len(payload))
	binary.BigEndian.PutUint32(out[0:4], uint32(8+len(payload)))
	copy(out[4:8], name)
	return append(out, payload...)
}

func appendU32(b []byte, v uint32) []byte {
	var tmp [4]byte
	binary.BigEndian.PutUint32(tmp[:], v)
	return append(b, tmp[:]...)
}

func appendU16(b []byte, v uint16) []byte {
	var tmp [2]byte
	binary.BigEndian.PutUint16(tmp[:], v)
	return append(b, tmp[:]...)
}

func appendU64(b []byte, v uint64) []byte {
	var tmp [8]byte
	binary.BigEndian.PutUint64(tmp[:], v)
	return append(b, tmp[:]...)
}
