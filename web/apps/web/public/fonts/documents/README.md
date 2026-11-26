# Document preview fonts

25 common Windows / Office Chinese font families, with 31 faces including
Microsoft YaHei / UI and DengXian regular, bold and light faces. All WOFF2 files
retain the complete character repertoire of the source face, including SimHei.
GB2312 FangSong / KaiTi and their modern counterparts are separate fonts.
The BA Word preview loads the font declarations with its lazy component and
installs them in the preview iframe head. Only that frame adds the host's
document font directory to its font policy. Browsers download the faces used
by the document, with aliases sharing URLs. Other hosts can use the shared
preview with its default font policy.

Standalone modern and legacy builds each include the fonts. The release image
stores them in the modern dist and links the legacy directory to that copy.

## Families

黑体、宋体、新宋体、仿宋、楷体、方正小标宋简体（小标宋体）、
仿宋_GB2312、楷体_GB2312、微软雅黑、微软雅黑 UI、等线、隶书、幼圆、
方正舒体、方正姚体、华文宋体、华文中宋、华文仿宋、华文楷体、华文细黑、
华文隶书、华文行楷、华文新魏、华文彩云、华文琥珀。

Chinese and English family names are both registered. Informal 小标宋体 / 小标宋 /
方正小标宋 names resolve to 方正小标宋简体; 仿宋体 resolves to 仿宋.
The new fonts do not substitute the GB2312 families.

## Source and conversion

`manifest.json` records each original source URL pinned to a commit, SHA256,
TTC face index, character count, copyright, embedded license and embedding flags.

- https://github.com/zispace/hanzi-fonts/tree/63f851f38e1f088976225e81f786670ce562a56d
- https://github.com/xoofee/chinese_fonts/tree/5f6db40c7cc93fb54e4cf16641ba54cf84889f62

Conversion with `fontTools.ttLib.TTFont(source, fontNumber=sourceFaceIndex)`:
set `flavor="woff2"` and save without subsetting. All source character mappings,
copyright/license name records and OS/2 embedding flags are checked against the
converted face. TTC faces with distinct metrics (SimSun / NSimSun and YaHei / UI)
are exported separately, rather than replacing one with an alias of the other.

## Distribution decision

产品负责人于 2026-11-26 决定将本字库随产品分发，授权未另行核实。
字体来源、版权记录和嵌入标记见同目录的 `manifest.json`。

Founder licensing: https://www.foundertype.com/index.php/FontInfo/index/id/164
