/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // ========== 见微 Market Insight 设计系统 ==========
        // 白底为主 + 近黑文字 + 正红强调（2026-10-07 按参考稿重建）
        ink: {
          900: "#1A1A1A",   // 标题
          800: "#2B2B2B",
          700: "#3D3D3D",   // 正文
          600: "#5A5A5A",
          500: "#767676",   // 次要
          400: "#9B9B9B",   // 辅助
          300: "#C4C4C4",   // 边框（深）
          200: "#DEDEDE",   // 边框（浅）
          100: "#EDEDED",
        },
        canvas: {
          DEFAULT: "#FFFFFF",
          card: "#FFFFFF",
          soft: "#F7F7F7",   // 浅灰底
          sunk: "#FAFAFA",
          side: "#FCFCFC",   // 侧边栏
        },
        brand: {
          DEFAULT: "#C8102E",  // 正红（参考稿红）
          soft: "#FDF0F2",     // 浅红底（选中态）
          dark: "#A00D25",
          line: "#F3D3D8",     // 红边框浅色
        },
        accent: { DEFAULT: "#C8102E", soft: "#FDF0F2", dark: "#A00D25" },
        // A 股：红涨绿跌
        bull: "#C8102E",
        bear: "#0E8A43",
        line: "#E5E5E5",
        amber: {
          50: "#FDF0F2", 100: "#F8DCE0", 200: "#F3C4CA", 300: "#E99AA4",
          400: "#DC6B78", 500: "#C8102E", 600: "#A00D25", 700: "#7A0A1C",
          800: "#520614", 900: "#2B030A", 950: "#160205",
        },
      },
      fontFamily: {
        sans: [
          "PingFang SC",
          "HarmonyOS Sans SC",
          "Microsoft YaHei",
          "Source Han Sans CN",
          "Noto Sans CJK SC",
          "Hiragino Sans GB",
          "-apple-system",
          "BlinkMacSystemFont",
          "Segoe UI",
          "Helvetica Neue",
          "Arial",
          "sans-serif",
        ],
        mono: ["SF Mono", "JetBrains Mono", "ui-monospace", "SFMono-Regular", "Menlo", "Consolas", "monospace"],
      },
      fontSize: {
        // 参考稿规格：页面标题 30 / 区块标题 18 / 正文 14 / 辅助 13 / 标注 12
        "2xs": ["12px", { lineHeight: "1.5" }],
        xs: ["13px", { lineHeight: "1.6" }],
        sm: ["14px", { lineHeight: "1.65" }],
        base: ["15px", { lineHeight: "1.7" }],
        lg: ["18px", { lineHeight: "1.5" }],      // 区块标题
        xl: ["20px", { lineHeight: "1.45" }],
        "2xl": ["24px", { lineHeight: "1.35" }],
        "3xl": ["30px", { lineHeight: "1.25" }],  // 页面标题
        "4xl": ["36px", { lineHeight: "1.2" }],
      },
      boxShadow: {
        // 参考稿几乎不用阴影，靠边框区分层次
        soft: "0 1px 2px rgba(0,0,0,0.03)",
        card: "0 1px 3px rgba(0,0,0,0.05)",
        pop: "0 4px 16px rgba(0,0,0,0.08)",
        ring: "0 0 0 3px rgba(200,16,46,0.10)",
      },
      borderRadius: {
        DEFAULT: "3px",
        md: "4px",
        lg: "6px",
      },
    },
  },
  plugins: [],
};
