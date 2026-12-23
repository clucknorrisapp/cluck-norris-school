// Data-driven renderer for the /learn/<asset> education pages — MULTILINGUAL.
// English content lives in data/learn-assets.json (produced by the research workflow);
// translations live in data/learn-assets.<lang>.json (same shape, translated fields only)
// and are overlay-merged onto the English base by server.js before rendering. This module
// turns a (possibly merged) content object into a full, house-styled HTML page (+ a hub
// index) in the requested language: UI chrome comes from the L dict below, URLs are
// path-prefixed (/learn/es/sol), and every page carries hreflang alternates for SEO.
// All content is escaped before it hits HTML.

const esc = require("./html-escape").escHtml;

// The school's 10 languages. 'en' is canonical (no URL prefix); the rest are prefixed.
const LANG_LABELS = { en: "EN", es: "ES", it: "IT", pt: "PT", vi: "VI", zh: "中文", hi: "हिंदी", ko: "한국어", tr: "TR", id: "ID" };

// Accessibility chrome (skip link, site nav, help/legal line, switcher label) per language. These
// reuse the school's own dictionary translations (public/i18n/<lang>.json) so a screen-reader user
// hears the same words on /learn as everywhere else. /learn does NOT load cluck-nav.js (its machine
// translation would fight the server-rendered languages), so it carries its own equivalents.
const CHROME = {
  en: {"skip": "Skip to main content", "legal": "Help and legal", "help": "Need help?", "privacy": "Privacy Policy", "terms": "Terms of Use", "a11y": "Accessibility", "home": "Home", "school": "School", "tools": "Tools", "ask": "Ask Cluck", "langLbl": "Language", "cur": "current", "site": "Cluck Norris"},
  es: {"skip": "Saltar al contenido principal", "legal": "Ayuda e información legal", "help": "¿Necesitas ayuda?", "privacy": "Política de privacidad", "terms": "Términos de uso", "a11y": "Accesibilidad", "home": "Inicio", "school": "Escuela", "tools": "Herramientas", "ask": "Pregunta a Cluck", "langLbl": "Idioma", "cur": "actual", "site": "Cluck Norris"},
  hi: {"skip": "मुख्य सामग्री पर जाएँ", "legal": "सहायता और कानूनी जानकारी", "help": "मदद चाहिए?", "privacy": "गोपनीयता नीति", "terms": "उपयोग की शर्तें", "a11y": "सुगम्यता", "home": "होम", "school": "स्कूल", "tools": "Tools", "ask": "Cluck से पूछें", "langLbl": "भाषा", "cur": "वर्तमान", "site": "Cluck Norris"},
  it: {"skip": "Vai al contenuto principale", "legal": "Assistenza e note legali", "help": "Serve aiuto?", "privacy": "Informativa sulla privacy", "terms": "Termini di utilizzo", "a11y": "Accessibilità", "home": "Home", "school": "Scuola", "tools": "Strumenti", "ask": "Chiedi a Cluck", "langLbl": "Lingua", "cur": "attuale", "site": "Cluck Norris"},
  pt: {"skip": "Pular para o conteúdo principal", "legal": "Ajuda e informações legais", "help": "Precisa de ajuda?", "privacy": "Política de privacidade", "terms": "Termos de uso", "a11y": "Acessibilidade", "home": "Início", "school": "Escola", "tools": "Ferramentas", "ask": "Pergunte ao Cluck", "langLbl": "Idioma", "cur": "atual", "site": "Cluck Norris"},
  vi: {"skip": "Chuyển đến nội dung chính", "legal": "Trợ giúp và pháp lý", "help": "Cần trợ giúp?", "privacy": "Chính sách quyền riêng tư", "terms": "Điều khoản sử dụng", "a11y": "Khả năng tiếp cận", "home": "Trang chủ", "school": "School", "tools": "Công cụ", "ask": "Hỏi Cluck", "langLbl": "Ngôn ngữ", "cur": "hiện tại", "site": "Cluck Norris"},
  zh: {"skip": "跳到主要内容", "legal": "帮助与法律信息", "help": "需要帮助？", "privacy": "隐私政策", "terms": "使用条款", "a11y": "无障碍", "home": "首页", "school": "学校", "tools": "工具", "ask": "问 Cluck", "langLbl": "语言", "cur": "当前", "site": "Cluck Norris"},
  ko: {"skip": "본문으로 건너뛰기", "legal": "도움말 및 법적 고지", "help": "도움이 필요하신가요?", "privacy": "개인정보 처리방침", "terms": "이용약관", "a11y": "접근성", "home": "홈", "school": "학교", "tools": "도구", "ask": "Ask Cluck", "langLbl": "언어", "cur": "현재", "site": "Cluck Norris"},
  tr: {"skip": "Ana içeriğe geç", "legal": "Yardım ve yasal bilgiler", "help": "Yardıma mı ihtiyacınız var?", "privacy": "Gizlilik Politikası", "terms": "Kullanım Koşulları", "a11y": "Erişilebilirlik", "home": "Ana sayfa", "school": "Okul", "tools": "Araçlar", "ask": "Ask Cluck", "langLbl": "Dil", "cur": "geçerli", "site": "Cluck Norris"},
  id: {"skip": "Langsung ke konten utama", "legal": "Bantuan dan informasi hukum", "help": "Butuh bantuan?", "privacy": "Kebijakan Privasi", "terms": "Ketentuan Penggunaan", "a11y": "Aksesibilitas", "home": "Beranda", "school": "Sekolah", "tools": "Tools", "ask": "Ask Cluck", "langLbl": "Bahasa", "cur": "saat ini", "site": "Cluck Norris"},
};
const chrome = (lang) => CHROME[lang] || CHROME.en;

// UI chrome strings per language. Content comes translated from the data files;
// these cover everything the TEMPLATE itself says.
const L = {
  en: {
    whatIs: (n) => `What is ${n}?`, how: "How it works", building: "What they're building",
    facts: "Quick facts", eco: "The ecosystem", history: "History", risks: "The honest risks",
    invest: "How to invest (safely)", askTitle: (n) => `Ask Cluck about ${n}`,
    askSub: "Stuck on something above? Ask the professor — he answers in plain English.",
    askPlaceholder: (n) => `Ask anything about ${n}…`, askBtn: "Ask",
    sugg1: "vs. Bitcoin?", sugg2: "Biggest risks?", sugg3: "Store it safely?",
    suggQ1: (n) => `In simple terms, what makes ${n} different from Bitcoin?`,
    suggQ2: (n) => `What are the biggest risks of holding ${n}?`,
    suggQ3: (n) => `How do I store ${n} safely?`,
    thinking: "Cluck is thinking…", commsDown: "Comms down — try again.",
    ctaTitle: "Learn crypto the hard-knocks way",
    ctaBody: (n) => `Understanding ${n} is one step. The Cluck Norris school teaches wallets, DeFi, scams, and self-custody for free — with a permanent, shareable transcript when you finish.`,
    ctaSchool: "Start the free school", ctaTools: "Free token tools", allChains: "All chains →",
    price: "PRICE (USD)", change: "24H CHANGE", mcap: "MARKET CAP",
    title: (n, t) => `What is ${n} (${t})? — Cluck Norris Crypto School`,
    desc: (n, t) => `${n} (${t}) explained without the hype: how it works, what the team is building, the honest risks, and how to get started. Free crypto education.`,
    og: (n, t) => `What is ${n} (${t})? — plain-English breakdown`,
    ogDesc: (n) => `How ${n} actually works, what it's building, the real risks, and where to start. No hype.`,
    hubTitle: "Learn Crypto — Every Chain, Explained | Cluck Norris School",
    hubH1: "Learn Crypto",
    hubDesc: "Plain-English guides to Bitcoin, Ethereum, Solana, XRP, and every top crypto asset. How they work, what they're building, the honest risks. Free.",
    hubTagline: "Every top chain and project, explained in plain English — how it works, what it's building, and the honest risks. No hype, no shilling.",
    hubPick: "Pick an asset", hubCtaTitle: "Ready to go deeper?",
    hubCtaBody: "The free school turns this knowledge into real skills — wallets, DeFi, scams, self-custody — with a permanent, shareable transcript.",
    disclaimer: "Educational content only — not financial advice. Crypto is volatile and risky; do your own research and never risk more than you can afford to lose.",
  },
  es: {
    whatIs: (n) => `¿Qué es ${n}?`, how: "Cómo funciona", building: "Qué están construyendo",
    facts: "Datos rápidos", eco: "El ecosistema", history: "Historia", risks: "Los riesgos, sin filtros",
    invest: "Cómo invertir (con cabeza)", askTitle: (n) => `Pregúntale a Cluck sobre ${n}`,
    askSub: "¿Algo no te cuadra? Pregúntale al profesor — responde en lenguaje claro.",
    askPlaceholder: (n) => `Pregunta lo que quieras sobre ${n}…`, askBtn: "Preguntar",
    sugg1: "¿vs. Bitcoin?", sugg2: "¿Mayores riesgos?", sugg3: "¿Cómo guardarlo?",
    suggQ1: (n) => `En términos simples, ¿qué hace diferente a ${n} de Bitcoin?`,
    suggQ2: (n) => `¿Cuáles son los mayores riesgos de tener ${n}?`,
    suggQ3: (n) => `¿Cómo guardo ${n} de forma segura?`,
    thinking: "Cluck está pensando…", commsDown: "Sin conexión — inténtalo de nuevo.",
    ctaTitle: "Aprende cripto a la escuela de los golpes",
    ctaBody: (n) => `Entender ${n} es solo un paso. La escuela de Cluck Norris enseña wallets, DeFi, estafas y autocustodia gratis — con un expediente permanente y compartible al terminar.`,
    ctaSchool: "Empieza la escuela gratis", ctaTools: "Herramientas gratis", allChains: "Todas las chains →",
    price: "PRECIO (USD)", change: "CAMBIO 24H", mcap: "CAP. DE MERCADO",
    title: (n, t) => `¿Qué es ${n} (${t})? — Escuela Cripto Cluck Norris`,
    desc: (n, t) => `${n} (${t}) explicado sin humo: cómo funciona, qué está construyendo el equipo, los riesgos honestos y cómo empezar. Educación cripto gratis.`,
    og: (n, t) => `¿Qué es ${n} (${t})? — explicado en claro`,
    ogDesc: (n) => `Cómo funciona ${n} de verdad, qué está construyendo, los riesgos reales y por dónde empezar. Sin humo.`,
    hubTitle: "Aprende Cripto — Cada Chain, Explicada | Escuela Cluck Norris",
    hubH1: "Aprende Cripto",
    hubDesc: "Guías en lenguaje claro de Bitcoin, Ethereum, Solana, XRP y los principales activos cripto. Cómo funcionan, qué construyen, los riesgos honestos. Gratis.",
    hubTagline: "Cada chain y proyecto importante, explicado en lenguaje claro — cómo funciona, qué construye y los riesgos honestos. Sin humo, sin shilling.",
    hubPick: "Elige un activo", hubCtaTitle: "¿Listo para ir más a fondo?",
    hubCtaBody: "La escuela gratis convierte este conocimiento en habilidades reales — wallets, DeFi, estafas, autocustodia — con un expediente permanente y compartible.",
    disclaimer: "Contenido educativo — no es asesoría financiera. Las cripto son volátiles y arriesgadas; investiga por tu cuenta y nunca arriesgues más de lo que puedas perder.",
  },
  it: {
    whatIs: (n) => `Cos'è ${n}?`, how: "Come funziona", building: "Cosa stanno costruendo",
    facts: "Fatti rapidi", eco: "L'ecosistema", history: "Storia", risks: "I rischi, detti onestamente",
    invest: "Come investire (in sicurezza)", askTitle: (n) => `Chiedi a Cluck di ${n}`,
    askSub: "Qualcosa non ti torna? Chiedi al professore — risponde in parole semplici.",
    askPlaceholder: (n) => `Chiedi qualsiasi cosa su ${n}…`, askBtn: "Chiedi",
    sugg1: "vs. Bitcoin?", sugg2: "Rischi principali?", sugg3: "Come custodirlo?",
    suggQ1: (n) => `In parole semplici, cosa rende ${n} diverso da Bitcoin?`,
    suggQ2: (n) => `Quali sono i rischi principali nel detenere ${n}?`,
    suggQ3: (n) => `Come custodisco ${n} in modo sicuro?`,
    thinking: "Cluck sta pensando…", commsDown: "Connessione assente — riprova.",
    ctaTitle: "Impara le cripto alla scuola dei duri colpi",
    ctaBody: (n) => `Capire ${n} è solo un passo. La scuola di Cluck Norris insegna wallet, DeFi, truffe e autocustodia gratis — con un attestato permanente e condivisibile quando finisci.`,
    ctaSchool: "Inizia la scuola gratuita", ctaTools: "Strumenti gratuiti", allChains: "Tutte le chain →",
    price: "PREZZO (USD)", change: "VARIAZIONE 24H", mcap: "CAP. DI MERCATO",
    title: (n, t) => `Cos'è ${n} (${t})? — Scuola Crypto Cluck Norris`,
    desc: (n, t) => `${n} (${t}) spiegato senza hype: come funziona, cosa sta costruendo il team, i rischi onesti e come iniziare. Educazione crypto gratuita.`,
    og: (n, t) => `Cos'è ${n} (${t})? — spiegato in parole semplici`,
    ogDesc: (n) => `Come funziona davvero ${n}, cosa sta costruendo, i rischi reali e da dove iniziare. Zero hype.`,
    hubTitle: "Impara le Crypto — Ogni Chain, Spiegata | Scuola Cluck Norris",
    hubH1: "Impara le Crypto",
    hubDesc: "Guide in parole semplici a Bitcoin, Ethereum, Solana, XRP e ai principali asset crypto. Come funzionano, cosa costruiscono, i rischi onesti. Gratis.",
    hubTagline: "Ogni chain e progetto importante, spiegato in parole semplici — come funziona, cosa costruisce e i rischi onesti. Niente hype, niente shilling.",
    hubPick: "Scegli un asset", hubCtaTitle: "Pronto ad andare più a fondo?",
    hubCtaBody: "La scuola gratuita trasforma questa conoscenza in competenze reali — wallet, DeFi, truffe, autocustodia — con un attestato permanente e condivisibile.",
    disclaimer: "Contenuto educativo — non è consulenza finanziaria. Le cripto sono volatili e rischiose; fai le tue ricerche e non rischiare mai più di quanto puoi permetterti di perdere.",
  },
  pt: {
    whatIs: (n) => `O que é ${n}?`, how: "Como funciona", building: "O que estão construindo",
    facts: "Fatos rápidos", eco: "O ecossistema", history: "História", risks: "Os riscos, com honestidade",
    invest: "Como investir (com segurança)", askTitle: (n) => `Pergunte ao Cluck sobre ${n}`,
    askSub: "Travou em algo? Pergunte ao professor — ele responde em linguagem simples.",
    askPlaceholder: (n) => `Pergunte qualquer coisa sobre ${n}…`, askBtn: "Perguntar",
    sugg1: "vs. Bitcoin?", sugg2: "Maiores riscos?", sugg3: "Como guardar?",
    suggQ1: (n) => `Em termos simples, o que torna ${n} diferente do Bitcoin?`,
    suggQ2: (n) => `Quais são os maiores riscos de manter ${n}?`,
    suggQ3: (n) => `Como guardo ${n} com segurança?`,
    thinking: "Cluck está pensando…", commsDown: "Sem conexão — tente de novo.",
    ctaTitle: "Aprenda cripto na escola da porrada",
    ctaBody: (n) => `Entender ${n} é só um passo. A escola do Cluck Norris ensina wallets, DeFi, golpes e autocustódia de graça — com um histórico permanente e compartilhável quando você conclui.`,
    ctaSchool: "Comece a escola grátis", ctaTools: "Ferramentas grátis", allChains: "Todas as chains →",
    price: "PREÇO (USD)", change: "VARIAÇÃO 24H", mcap: "CAP. DE MERCADO",
    title: (n, t) => `O que é ${n} (${t})? — Escola Cripto Cluck Norris`,
    desc: (n, t) => `${n} (${t}) explicado sem hype: como funciona, o que a equipe está construindo, os riscos honestos e como começar. Educação cripto grátis.`,
    og: (n, t) => `O que é ${n} (${t})? — explicado em bom português`,
    ogDesc: (n) => `Como ${n} funciona de verdade, o que está construindo, os riscos reais e por onde começar. Sem hype.`,
    hubTitle: "Aprenda Cripto — Cada Chain, Explicada | Escola Cluck Norris",
    hubH1: "Aprenda Cripto",
    hubDesc: "Guias em linguagem simples de Bitcoin, Ethereum, Solana, XRP e os principais ativos cripto. Como funcionam, o que constroem, os riscos honestos. Grátis.",
    hubTagline: "Cada chain e projeto importante, explicado em linguagem simples — como funciona, o que constrói e os riscos honestos. Sem hype, sem shilling.",
    hubPick: "Escolha um ativo", hubCtaTitle: "Pronto para ir mais fundo?",
    hubCtaBody: "A escola grátis transforma esse conhecimento em habilidades reais — wallets, DeFi, golpes, autocustódia — com um histórico permanente e compartilhável.",
    disclaimer: "Conteúdo educativo — não é aconselhamento financeiro. Cripto é volátil e arriscado; pesquise por conta própria e nunca arrisque mais do que pode perder.",
  },
  vi: {
    whatIs: (n) => `${n} là gì?`, how: "Cách hoạt động", building: "Họ đang xây dựng gì",
    facts: "Thông tin nhanh", eco: "Hệ sinh thái", history: "Lịch sử", risks: "Rủi ro, nói thẳng",
    invest: "Cách đầu tư (an toàn)", askTitle: (n) => `Hỏi Cluck về ${n}`,
    askSub: "Chưa hiểu chỗ nào? Hỏi giáo sư — trả lời bằng ngôn ngữ dễ hiểu.",
    askPlaceholder: (n) => `Hỏi bất cứ điều gì về ${n}…`, askBtn: "Hỏi",
    sugg1: "so với Bitcoin?", sugg2: "Rủi ro lớn nhất?", sugg3: "Lưu trữ an toàn?",
    suggQ1: (n) => `Nói đơn giản, ${n} khác Bitcoin ở điểm nào?`,
    suggQ2: (n) => `Những rủi ro lớn nhất khi nắm giữ ${n} là gì?`,
    suggQ3: (n) => `Làm sao để lưu trữ ${n} an toàn?`,
    thinking: "Cluck đang suy nghĩ…", commsDown: "Mất kết nối — thử lại.",
    ctaTitle: "Học crypto kiểu trường đời",
    ctaBody: (n) => `Hiểu ${n} mới chỉ là một bước. Trường Cluck Norris dạy ví, DeFi, lừa đảo và tự lưu ký miễn phí — kèm bảng thành tích vĩnh viễn, chia sẻ được khi bạn hoàn thành.`,
    ctaSchool: "Bắt đầu học miễn phí", ctaTools: "Công cụ miễn phí", allChains: "Tất cả các chain →",
    price: "GIÁ (USD)", change: "THAY ĐỔI 24H", mcap: "VỐN HÓA",
    title: (n, t) => `${n} (${t}) là gì? — Trường Crypto Cluck Norris`,
    desc: (n, t) => `${n} (${t}) giải thích không thổi phồng: cách hoạt động, đội ngũ đang xây gì, rủi ro thẳng thắn và cách bắt đầu. Giáo dục crypto miễn phí.`,
    og: (n, t) => `${n} (${t}) là gì? — giải thích dễ hiểu`,
    ogDesc: (n) => `${n} thực sự hoạt động ra sao, đang xây dựng gì, rủi ro thật và bắt đầu từ đâu. Không thổi phồng.`,
    hubTitle: "Học Crypto — Mọi Chain, Giải Thích Rõ | Trường Cluck Norris",
    hubH1: "Học Crypto",
    hubDesc: "Hướng dẫn dễ hiểu về Bitcoin, Ethereum, Solana, XRP và mọi tài sản crypto hàng đầu. Cách hoạt động, đang xây gì, rủi ro thẳng thắn. Miễn phí.",
    hubTagline: "Mọi chain và dự án hàng đầu, giải thích bằng ngôn ngữ dễ hiểu — cách hoạt động, đang xây gì và rủi ro thẳng thắn. Không hype, không shill.",
    hubPick: "Chọn một tài sản", hubCtaTitle: "Sẵn sàng tìm hiểu sâu hơn?",
    hubCtaBody: "Trường miễn phí biến kiến thức này thành kỹ năng thật — ví, DeFi, lừa đảo, tự lưu ký — kèm bảng thành tích vĩnh viễn, chia sẻ được.",
    disclaimer: "Nội dung giáo dục — không phải lời khuyên tài chính. Crypto biến động và rủi ro; tự nghiên cứu và đừng bao giờ mạo hiểm nhiều hơn số tiền bạn có thể mất.",
  },
  zh: {
    whatIs: (n) => `什么是${n}？`, how: "运作原理", building: "他们正在构建什么",
    facts: "快速要点", eco: "生态系统", history: "发展历程", risks: "诚实的风险",
    invest: "如何（安全地）投资", askTitle: (n) => `向Cluck提问：${n}`,
    askSub: "上面有不懂的？问教授——他用大白话回答。",
    askPlaceholder: (n) => `关于${n}，随便问…`, askBtn: "提问",
    sugg1: "和比特币比？", sugg2: "最大风险？", sugg3: "如何安全保管？",
    suggQ1: (n) => `用简单的话说，${n}和比特币有什么不同？`,
    suggQ2: (n) => `持有${n}最大的风险是什么？`,
    suggQ3: (n) => `如何安全地保管${n}？`,
    thinking: "Cluck思考中…", commsDown: "连接失败——请重试。",
    ctaTitle: "用「硬核学堂」的方式学加密",
    ctaBody: (n) => `理解${n}只是第一步。Cluck Norris学堂免费教你钱包、DeFi、防骗和自托管——学完还能拿到可永久分享的成绩单。`,
    ctaSchool: "免费开始学习", ctaTools: "免费代币工具", allChains: "全部链 →",
    price: "价格 (USD)", change: "24小时涨跌", mcap: "市值",
    title: (n, t) => `什么是${n}（${t}）？— Cluck Norris 加密学堂`,
    desc: (n, t) => `不吹不黑讲清楚${n}（${t}）：运作原理、团队正在构建什么、诚实的风险以及如何入门。免费加密教育。`,
    og: (n, t) => `什么是${n}（${t}）？— 大白话讲解`,
    ogDesc: (n) => `${n}究竟如何运作、正在构建什么、真实的风险以及从哪里开始。不吹不黑。`,
    hubTitle: "学加密 — 每条链都讲明白 | Cluck Norris 学堂",
    hubH1: "学加密",
    hubDesc: "用大白话讲解比特币、以太坊、Solana、XRP等所有主流加密资产。运作原理、在建什么、诚实的风险。免费。",
    hubTagline: "每条主流链和项目，用大白话讲明白——运作原理、在建什么、诚实的风险。不吹捧，不喊单。",
    hubPick: "选择一个资产", hubCtaTitle: "想学得更深入？",
    hubCtaBody: "免费学堂把这些知识变成真本事——钱包、DeFi、防骗、自托管——还有可永久分享的成绩单。",
    disclaimer: "仅为教育内容，不构成财务建议。加密货币波动大、风险高；请自行研究，切勿投入超过承受能力的资金。",
  },
  hi: {
    whatIs: (n) => `${n} क्या है?`, how: "यह कैसे काम करता है", building: "वे अभी क्या बना रहे हैं",
    facts: "झटपट तथ्य", eco: "इकोसिस्टम", history: "इतिहास", risks: "ईमानदार जोखिम",
    invest: "(सुरक्षित) निवेश कैसे करें", askTitle: (n) => `Cluck से ${n} के बारे में पूछें`,
    askSub: "कुछ समझ नहीं आया? प्रोफेसर से पूछें — आसान भाषा में जवाब मिलेगा।",
    askPlaceholder: (n) => `${n} के बारे में कुछ भी पूछें…`, askBtn: "पूछें",
    sugg1: "बनाम Bitcoin?", sugg2: "सबसे बड़े जोखिम?", sugg3: "सुरक्षित कैसे रखें?",
    suggQ1: (n) => `आसान शब्दों में, ${n} Bitcoin से कैसे अलग है?`,
    suggQ2: (n) => `${n} रखने के सबसे बड़े जोखिम क्या हैं?`,
    suggQ3: (n) => `${n} को सुरक्षित कैसे रखूं?`,
    thinking: "Cluck सोच रहा है…", commsDown: "कनेक्शन नहीं — फिर कोशिश करें।",
    ctaTitle: "क्रिप्टो सीखें, ठोकरों वाले स्कूल से",
    ctaBody: (n) => `${n} को समझना बस एक कदम है। Cluck Norris स्कूल मुफ़्त में वॉलेट, DeFi, स्कैम और सेल्फ-कस्टडी सिखाता है — कोर्स पूरा करने पर स्थायी, शेयर करने योग्य ट्रांसक्रिप्ट भी।`,
    ctaSchool: "मुफ़्त स्कूल शुरू करें", ctaTools: "मुफ़्त टोकन टूल्स", allChains: "सभी चेन →",
    price: "क़ीमत (USD)", change: "24 घंटे बदलाव", mcap: "मार्केट कैप",
    title: (n, t) => `${n} (${t}) क्या है? — Cluck Norris क्रिप्टो स्कूल`,
    desc: (n, t) => `${n} (${t}) बिना हाइप के समझाया गया: यह कैसे काम करता है, टीम क्या बना रही है, ईमानदार जोखिम और शुरुआत कैसे करें। मुफ़्त क्रिप्टो शिक्षा।`,
    og: (n, t) => `${n} (${t}) क्या है? — आसान भाषा में`,
    ogDesc: (n) => `${n} असल में कैसे काम करता है, क्या बना रहा है, असली जोखिम और कहां से शुरू करें। बिना हाइप।`,
    hubTitle: "क्रिप्टो सीखें — हर चेन, आसान भाषा में | Cluck Norris स्कूल",
    hubH1: "क्रिप्टो सीखें",
    hubDesc: "Bitcoin, Ethereum, Solana, XRP और हर बड़े क्रिप्टो एसेट की आसान भाषा में गाइड। कैसे काम करते हैं, क्या बना रहे हैं, ईमानदार जोखिम। मुफ़्त।",
    hubTagline: "हर बड़ी चेन और प्रोजेक्ट, आसान भाषा में — कैसे काम करता है, क्या बना रहा है, और ईमानदार जोखिम। न हाइप, न शिलिंग।",
    hubPick: "एक एसेट चुनें", hubCtaTitle: "और गहराई में जाना है?",
    hubCtaBody: "मुफ़्त स्कूल इस ज्ञान को असली हुनर में बदलता है — वॉलेट, DeFi, स्कैम, सेल्फ-कस्टडी — स्थायी, शेयर करने योग्य ट्रांसक्रिप्ट के साथ।",
    disclaimer: "केवल शैक्षिक सामग्री — वित्तीय सलाह नहीं। क्रिप्टो अस्थिर और जोखिम भरा है; अपनी रिसर्च करें और उतना ही लगाएं जितना खोने की क्षमता हो।",
  },
  ko: {
    whatIs: (n) => `${n}(이)란 무엇인가?`, how: "작동 방식", building: "지금 만들고 있는 것",
    facts: "핵심 정보", eco: "생태계", history: "역사", risks: "솔직한 위험",
    invest: "(안전하게) 투자하는 법", askTitle: (n) => `${n}에 대해 Cluck에게 물어보세요`,
    askSub: "위 내용 중 막히는 부분이 있나요? 교수님께 물어보세요 — 쉬운 말로 답해 줍니다.",
    askPlaceholder: (n) => `${n}에 대해 무엇이든 물어보세요…`, askBtn: "질문하기",
    sugg1: "Bitcoin과 차이?", sugg2: "가장 큰 위험?", sugg3: "안전한 보관법?",
    suggQ1: (n) => `쉽게 말해, ${n}의 Bitcoin과 다른 점은 무엇인가요?`,
    suggQ2: (n) => `${n} 보유 시 가장 큰 위험은 무엇인가요?`,
    suggQ3: (n) => `${n}의 안전한 보관 방법은 무엇인가요?`,
    thinking: "Cluck이 생각 중…", commsDown: "연결이 끊겼습니다 — 다시 시도하세요.",
    ctaTitle: "크립토를 산전수전 학교에서 배우세요",
    ctaBody: (n) => `${n}에 대한 이해는 한 걸음일 뿐입니다. Cluck Norris 스쿨은 지갑, DeFi, 사기, 셀프 커스터디를 무료로 가르칩니다 — 수료하면 평생 남는 공유 가능한 성적표를 드립니다.`,
    ctaSchool: "무료 스쿨 시작하기", ctaTools: "무료 토큰 도구", allChains: "모든 체인 →",
    price: "가격 (USD)", change: "24시간 변동", mcap: "시가총액",
    title: (n, t) => `${n} (${t}) 쉽게 이해하기 — Cluck Norris 크립토 스쿨`,
    desc: (n, t) => `과장 없이 설명하는 ${n} (${t}): 작동 방식, 팀이 만들고 있는 것, 솔직한 위험, 시작하는 방법. 무료 크립토 교육.`,
    og: (n, t) => `${n} (${t}) — 쉬운 말로 풀어보기`,
    ogDesc: (n) => `${n}의 실제 작동 방식, 만들고 있는 것, 진짜 위험과 시작점. 과장 없이.`,
    hubTitle: "크립토 배우기 — 모든 체인을 쉽게 | Cluck Norris 스쿨",
    hubH1: "크립토 배우기",
    hubDesc: "Bitcoin, Ethereum, Solana, XRP 등 주요 크립토 자산을 쉬운 말로 설명하는 가이드. 작동 방식, 만들고 있는 것, 솔직한 위험. 무료.",
    hubTagline: "주요 체인과 프로젝트를 쉬운 말로 — 작동 방식, 만들고 있는 것, 솔직한 위험까지. 과장도, 홍보도 없습니다.",
    hubPick: "자산을 고르세요", hubCtaTitle: "더 깊이 들어가 볼까요?",
    hubCtaBody: "무료 스쿨은 이 지식을 실전 기술로 바꿔 줍니다 — 지갑, DeFi, 사기, 셀프 커스터디 — 평생 남는 공유 가능한 성적표와 함께.",
    disclaimer: "교육용 콘텐츠일 뿐 금융 조언이 아닙니다. 크립토는 변동성이 크고 위험합니다. 스스로 조사하고, 잃어도 괜찮은 금액 이상은 절대 걸지 마세요.",
  },
  tr: {
    whatIs: (n) => `${n} nedir?`, how: "Nasıl çalışır", building: "Ne inşa ediyorlar",
    facts: "Kısa bilgiler", eco: "Ekosistem", history: "Tarihçe", risks: "Dürüst riskler",
    invest: "Nasıl yatırım yapılır (güvenle)", askTitle: (n) => `${n} hakkında Cluck'a sor`,
    askSub: "Yukarıda takıldığın bir yer mi var? Profesöre sor — sade bir dille cevaplıyor.",
    askPlaceholder: (n) => `${n} hakkında her şeyi sor…`, askBtn: "Sor",
    sugg1: "Bitcoin'den farkı?", sugg2: "En büyük riskler?", sugg3: "Güvenle saklama?",
    suggQ1: (n) => `Basitçe anlat: ${n} ile Bitcoin arasındaki fark ne?`,
    suggQ2: (n) => `${n} tutmanın en büyük riskleri neler?`,
    suggQ3: (n) => `${n} nasıl güvenle saklanır?`,
    thinking: "Cluck düşünüyor…", commsDown: "Bağlantı yok — tekrar dene.",
    ctaTitle: "Kriptoyu zor yoldan, hayat okulunda öğren",
    ctaBody: (n) => `${n} konusunu anlamak sadece bir adım. Cluck Norris okulu cüzdanları, DeFi'yi, dolandırıcılıkları ve kendi kendine saklamayı ücretsiz öğretir — bitirdiğinde kalıcı, paylaşılabilir bir transkriptle.`,
    ctaSchool: "Ücretsiz okula başla", ctaTools: "Ücretsiz token araçları", allChains: "Tüm zincirler →",
    price: "FİYAT (USD)", change: "24S DEĞİŞİM", mcap: "PİYASA DEĞERİ",
    title: (n, t) => `${n} (${t}) nedir? — Cluck Norris Kripto Okulu`,
    desc: (n, t) => `Abartısız anlatımla ${n} (${t}): nasıl çalışır, ekip ne inşa ediyor, dürüst riskler ve nasıl başlanır. Ücretsiz kripto eğitimi.`,
    og: (n, t) => `${n} (${t}) nedir? — sade bir anlatım`,
    ogDesc: (n) => `${n} gerçekte nasıl çalışır, ne inşa ediyor, gerçek riskler ve nereden başlanır. Abartı yok.`,
    hubTitle: "Kripto Öğren — Her Zincir, Sade Anlatımla | Cluck Norris Okulu",
    hubH1: "Kripto Öğren",
    hubDesc: "Bitcoin, Ethereum, Solana, XRP ve tüm önde gelen kripto varlıklar için sade rehberler. Nasıl çalışırlar, ne inşa ediyorlar, dürüst riskler. Ücretsiz.",
    hubTagline: "Önde gelen her zincir ve proje, sade bir dille — nasıl çalışır, ne inşa ediyor ve dürüst riskler. Abartı yok, reklam yok.",
    hubPick: "Bir varlık seç", hubCtaTitle: "Daha derine inmeye hazır mısın?",
    hubCtaBody: "Ücretsiz okul bu bilgiyi gerçek becerilere dönüştürür — cüzdanlar, DeFi, dolandırıcılıklar, kendi kendine saklama — kalıcı, paylaşılabilir bir transkriptle.",
    disclaimer: "Yalnızca eğitim içeriğidir — yatırım tavsiyesi değildir. Kripto oynak ve risklidir; kendi araştırmanı yap ve kaybetmeyi göze alabileceğinden fazlasını asla riske atma.",
  },
  id: {
    whatIs: (n) => `Apa itu ${n}?`, how: "Cara kerjanya", building: "Apa yang sedang mereka bangun",
    facts: "Fakta singkat", eco: "Ekosistem", history: "Sejarah", risks: "Risiko apa adanya",
    invest: "Cara berinvestasi (dengan aman)", askTitle: (n) => `Tanya Cluck tentang ${n}`,
    askSub: "Ada yang membingungkan di atas? Tanya sang profesor — jawabannya pakai bahasa sederhana.",
    askPlaceholder: (n) => `Tanyakan apa saja tentang ${n}…`, askBtn: "Tanya",
    sugg1: "vs. Bitcoin?", sugg2: "Risiko terbesar?", sugg3: "Simpan dengan aman?",
    suggQ1: (n) => `Secara sederhana, apa yang membuat ${n} berbeda dari Bitcoin?`,
    suggQ2: (n) => `Apa risiko terbesar memegang ${n}?`,
    suggQ3: (n) => `Bagaimana cara menyimpan ${n} dengan aman?`,
    thinking: "Cluck sedang berpikir…", commsDown: "Koneksi terputus — coba lagi.",
    ctaTitle: "Belajar kripto dengan cara sekolah kehidupan",
    ctaBody: (n) => `Memahami ${n} baru satu langkah. Sekolah Cluck Norris mengajarkan wallet, DeFi, penipuan, dan self-custody secara gratis — dengan transkrip permanen yang bisa dibagikan setelah selesai.`,
    ctaSchool: "Mulai sekolah gratis", ctaTools: "Alat token gratis", allChains: "Semua chain →",
    price: "HARGA (USD)", change: "PERUBAHAN 24J", mcap: "KAPITALISASI PASAR",
    title: (n, t) => `Apa itu ${n} (${t})? — Sekolah Kripto Cluck Norris`,
    desc: (n, t) => `${n} (${t}) dijelaskan tanpa hype: cara kerjanya, apa yang dibangun timnya, risiko apa adanya, dan cara memulai. Edukasi kripto gratis.`,
    og: (n, t) => `Apa itu ${n} (${t})? — penjelasan sederhana`,
    ogDesc: (n) => `Cara ${n} benar-benar bekerja, apa yang dibangunnya, risiko nyata, dan dari mana memulai. Tanpa hype.`,
    hubTitle: "Belajar Kripto — Setiap Chain, Dijelaskan | Sekolah Cluck Norris",
    hubH1: "Belajar Kripto",
    hubDesc: "Panduan berbahasa sederhana tentang Bitcoin, Ethereum, Solana, XRP, dan aset kripto teratas lainnya. Cara kerjanya, apa yang dibangun, risiko apa adanya. Gratis.",
    hubTagline: "Setiap chain dan proyek teratas, dijelaskan dengan bahasa sederhana — cara kerjanya, apa yang dibangun, dan risiko apa adanya. Tanpa hype, tanpa promosi.",
    hubPick: "Pilih aset", hubCtaTitle: "Siap belajar lebih dalam?",
    hubCtaBody: "Sekolah gratis mengubah pengetahuan ini menjadi keterampilan nyata — wallet, DeFi, penipuan, self-custody — dengan transkrip permanen yang bisa dibagikan.",
    disclaimer: "Konten edukasi saja — bukan nasihat keuangan. Kripto itu fluktuatif dan berisiko; lakukan riset sendiri dan jangan pernah mempertaruhkan lebih dari yang sanggup kamu tanggung kehilangannya.",
  },
};

function urlFor(lang, slug) {
  const tail = slug ? `/${slug}` : "";
  return lang === "en" ? `/learn${tail}` : `/learn/${lang}${tail}`;
}
// `langs` = the languages actually available (English always + any with a complete
// translation file). Only these are advertised in hreflang + the switcher, so an
// unfinished translation never gets offered (it still serves via fallback if visited).
function hreflangs(slug, langs) {
  const links = (langs || ["en"]).map((lg) =>
    `<link rel="alternate" hreflang="${lg}" href="https://clucknorris.app${urlFor(lg, slug)}"/>`).join("\n");
  return links + `\n<link rel="alternate" hreflang="x-default" href="https://clucknorris.app${urlFor("en", slug)}"/>`;
}
// Floating bottom-right language switcher — matches the rest of the app's i18n widget
// (public/i18n.js). Here it navigates to the per-language URLs instead of client-side
// dict-swapping, since /learn is server-rendered per language.
const LANG_FULL = { en: "English", es: "Español", it: "Italiano", pt: "Português", vi: "Tiếng Việt", zh: "中文", hi: "हिन्दी", ko: "한국어", tr: "Türkçe", id: "Bahasa Indonesia" };
function langSwitcher(lang, slug, langs) {
  langs = langs || ["en"];
  if (langs.length < 2) return ""; // nothing to switch to — hide it
  const c = chrome(lang);
  // Each language name is announced in its own language (lang/hreflang); the current one is marked
  // with aria-current and a spoken "current", not only a check glyph.
  const items = langs.map((lg) =>
    lg === lang
      ? `<span class="lsw-it on" lang="${lg}" aria-current="true">${LANG_FULL[lg] || lg}<span class="ck-sr-only"> (${esc(c.cur)})</span><span aria-hidden="true"> ✓</span></span>`
      : `<a class="lsw-it" lang="${lg}" hreflang="${lg}" href="${urlFor(lg, slug)}">${LANG_FULL[lg] || lg}</a>`).join("");
  return `<nav class="lsw" translate="no" aria-label="${esc(c.langLbl)}">
    <div class="lsw-menu" id="lswMenu">${items}</div>
    <button type="button" class="lsw-btn" id="lswBtn" aria-expanded="false" aria-controls="lswMenu" aria-label="${esc(c.langLbl)}: ${LANG_LABELS[lang] || String(lang).toUpperCase()} (${esc(LANG_FULL[lang] || lang)})"><span aria-hidden="true">🌐 </span>${LANG_LABELS[lang] || String(lang).toUpperCase()}</button>
  </nav>
  <script>(function(){var b=document.getElementById('lswBtn'),m=document.getElementById('lswMenu');if(!b)return;
    function set(o,back){m.style.display=o?'flex':'none';b.setAttribute('aria-expanded',o?'true':'false');if(!o&&back)b.focus();}
    b.addEventListener('click',function(e){e.stopPropagation();set(m.style.display!=='flex');});
    document.addEventListener('click',function(){set(false);});
    document.addEventListener('keydown',function(e){if(e.key==='Escape'&&m.style.display==='flex'){set(false,true);}});
    document.querySelector('.lsw').addEventListener('focusout',function(e){if(!e.relatedTarget||!e.currentTarget.contains(e.relatedTarget))set(false);});})();</script>`;
}

const SHARED_CSS = `
  :root{color-scheme:dark;--bg:#0b0c0e;--card:#14151a;--border:rgba(255,255,255,0.09);--text:#FFEFE0;--body-text:#EAD8C8;--sub:#C9A892;--accent:#FFB627;--orange:#FF7A18;--green:#7BE26B;--red:#E81E0E;--head:'Anton',sans-serif;--body:'Chakra Petch',system-ui,sans-serif;--mono:ui-monospace,'Share Tech Mono',monospace;}
  *{box-sizing:border-box;margin:0;padding:0;}
  body{background:var(--bg);color:var(--text);font-family:var(--body);min-height:100vh;line-height:1.6;}
  .wrap{max-width:820px;margin:0 auto;padding:24px 16px 80px;}
  a{color:var(--accent);}
  .hero{background:linear-gradient(160deg,#16171d,#101116);border:1px solid var(--border);border-radius:16px;padding:26px 24px;margin-bottom:18px;position:relative;overflow:hidden;}
  .hero::after{content:"";position:absolute;top:-40%;right:-10%;width:280px;height:280px;background:radial-gradient(circle,var(--glow,rgba(255,182,39,0.18)),transparent 70%);pointer-events:none;}
  .brand-mini{font-family:var(--head);font-size:10px;letter-spacing:4px;color:var(--orange);margin-bottom:10px;}
  .brand-mini a{color:var(--orange);text-decoration:none;}
  .hero-row{display:flex;align-items:center;gap:18px;flex-wrap:wrap;}
  .coin-badge{width:66px;height:66px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-family:var(--head);font-size:20px;color:#fff;flex-shrink:0;text-shadow:0 1px 3px rgba(0,0,0,.5);background:#0d0e12;border:1px solid var(--border);overflow:hidden;}
  .coin-badge img{width:100%;height:100%;object-fit:contain;padding:2px;}
  .hero-id{flex:1;min-width:160px;}
  .hero h1{font-family:var(--head);font-size:46px;letter-spacing:.5px;line-height:.98;}
  .hero .ticker{font-family:var(--mono);font-size:13px;color:var(--sub);letter-spacing:1px;margin-top:6px;}
  .hero-px{text-align:right;margin-left:auto;}
  .hero-px .p{font-family:var(--mono);font-size:32px;font-weight:700;color:var(--text);line-height:1;}
  .hero-px .s{font-family:var(--mono);font-size:13.5px;margin-top:7px;letter-spacing:.3px;}
  .hero-px .chg{font-weight:700;}
  .hero-px .chg.green{color:var(--green);}.hero-px .chg.red{color:var(--red-text);}
  .hero-px .mc{color:var(--sub);}
  .hero .tagline{color:var(--body-text);margin-top:18px;font-size:17px;line-height:1.55;max-width:660px;}
  .lsw{position:fixed;bottom:calc(14px + env(safe-area-inset-bottom,0px));right:12px;z-index:2147483600;font-family:var(--body);}
  .lsw-btn{font-family:var(--body);font-size:13px;font-weight:700;letter-spacing:.5px;color:#FFD9A0;background:rgba(26,15,8,.96);border:1px solid rgba(255,122,24,.55);border-radius:999px;padding:8px 13px;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.5);-webkit-tap-highlight-color:transparent;}
  .lsw-menu{position:absolute;bottom:46px;right:0;display:none;flex-direction:column;gap:3px;background:rgba(20,11,6,.98);border:1px solid rgba(255,122,24,.45);border-radius:12px;padding:6px;box-shadow:0 8px 24px rgba(0,0,0,.55);min-width:132px;}
  .lsw-it{text-align:left;font-size:13px;font-weight:700;color:#FFD9A0;background:transparent;border:0;border-radius:8px;padding:8px 12px;cursor:pointer;white-space:nowrap;text-decoration:none;display:block;}
  .lsw-it:hover{color:#FFB627;background:rgba(255,122,24,.10);}
  .lsw-it.on{color:#FFB627;background:rgba(255,122,24,.14);}
  .price-strip{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0 22px;}
  .price-box{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:11px 16px;flex:1;min-width:120px;}
  .price-box .lbl{font-family:var(--mono);font-size:11px;color:var(--muted);letter-spacing:1px;}
  .price-box .val{font-family:var(--mono);font-size:19px;font-weight:700;color:var(--accent);margin-top:3px;}
  .price-box .val.green{color:var(--green);}.price-box .val.red{color:var(--red-text);}
  .card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:20px 22px;margin-bottom:16px;}
  .tv-wrap{height:420px;width:100%;border-radius:10px;overflow:hidden;border:1px solid var(--border);}
  @media(max-width:600px){.tv-wrap{height:340px;}}
  .card h2{font-family:var(--head);font-size:20px;letter-spacing:1px;margin-bottom:12px;color:var(--text);}
  .card p{color:var(--body-text);margin-bottom:12px;}
  .card p:last-child{margin-bottom:0;}
  .card ul{margin:6px 0 4px 4px;list-style:none;}
  .card li{color:var(--body-text);padding-left:20px;position:relative;margin-bottom:8px;}
  .card li::before{content:"\\25B8";position:absolute;left:0;color:var(--orange);}
  strong{color:var(--text);}
  .facts{width:100%;border-collapse:collapse;}
  .facts td{padding:9px 6px;border-bottom:1px solid rgba(255,255,255,0.05);font-size:14px;vertical-align:top;}
  .facts th{font-weight:400;text-align:left;padding:9px 6px;border-bottom:1px solid rgba(255,255,255,0.05);font-family:var(--mono);font-size:12px;color:var(--muted);letter-spacing:1px;width:40%;text-transform:uppercase;vertical-align:top;}
  .facts td:first-child{font-family:var(--mono);font-size:11px;color:var(--muted);letter-spacing:1px;width:40%;text-transform:uppercase;}
  .facts td:last-child{color:var(--body-text);}
  .timeline{list-style:none;}
  .timeline li{padding-left:64px;position:relative;margin-bottom:12px;color:var(--body-text);}
  .timeline li::before{content:none;}
  .timeline .yr{position:absolute;left:0;top:0;font-family:var(--mono);font-size:12px;color:var(--accent);font-weight:700;}
  .risk{background:rgba(232,30,14,0.06);border:1px solid rgba(232,30,14,0.22);border-radius:12px;padding:20px 22px;margin-bottom:16px;}
  .risk h2{color:#FF8A7A;}
  .risk li::before{color:var(--red);}
  .cta{background:linear-gradient(160deg,#1a1408,#14151a);border:1px solid rgba(255,182,39,0.28);border-radius:14px;padding:24px;text-align:center;margin-bottom:16px;}
  .cta h2{font-family:var(--head);font-size:22px;letter-spacing:1px;margin-bottom:8px;}
  .cta p{color:var(--body-text);margin-bottom:16px;}
  .btn-row{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;}
  .btn{background:var(--cta-grad);color:var(--on-cta);text-decoration:none;font-family:var(--head);font-size:14px;letter-spacing:1px;padding:12px 22px;border-radius:10px;}
  .btn.ghost{background:transparent;border:1px solid var(--border);color:var(--text);}
  .chips{display:flex;gap:7px;flex-wrap:wrap;margin-top:14px;justify-content:center;}
  .chip{font-family:var(--mono);font-size:12px;min-height:24px;display:inline-flex;align-items:center;color:var(--sub);background:rgba(255,255,255,0.04);border:1px solid var(--border);border-radius:20px;padding:5px 12px;text-decoration:none;}
  .chip:hover{border-color:var(--accent);color:var(--accent);}
  .footer-tag{text-align:center;margin-top:30px;padding-top:20px;border-top:1px solid var(--border);font-family:var(--head);font-size:11px;color:var(--sub);letter-spacing:3px;}
  .footer-tag a{color:var(--orange);text-decoration:none;}
  .disclaimer{font-size:12.5px;color:var(--muted);text-align:center;margin-top:14px;line-height:1.5;}
  .hub-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin-top:8px;}
  .hub-card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:16px;text-decoration:none;display:flex;align-items:center;gap:12px;transition:border-color .15s;}
  .hub-card:hover{border-color:var(--accent);}
  .hub-card .b{width:40px;height:40px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-family:var(--head);font-size:13px;color:#fff;flex-shrink:0;background:#0d0e12;border:1px solid var(--border);overflow:hidden;}
  .hub-card .b img{width:100%;height:100%;object-fit:contain;padding:2px;}
  .hub-card .n{font-family:var(--head);font-size:15px;color:var(--text);letter-spacing:1px;}
  .hub-card .t{font-family:var(--mono);font-size:11px;color:var(--muted);}
  .ask{background:linear-gradient(160deg,#131820,#101116);border:1px solid rgba(255,182,39,0.22);border-radius:14px;padding:20px 22px;margin-bottom:16px;}
  .ask h2{font-family:var(--head);font-size:20px;letter-spacing:1px;margin-bottom:6px;}
  .ask .sub{color:var(--sub);font-size:13px;margin-bottom:14px;}
  .ask-sugg{display:flex;gap:7px;flex-wrap:wrap;margin-bottom:12px;}
  .ask-sugg button{font-family:var(--mono);font-size:12px;min-height:32px;color:var(--sub);background:rgba(255,255,255,0.04);border:1px solid var(--border);border-radius:20px;padding:6px 12px;cursor:pointer;}
  .ask-sugg button:hover{border-color:var(--accent);color:var(--accent);}
  .ask-form{display:flex;gap:8px;}
  .ask-form input{flex:1;background:rgba(255,255,255,0.04);border:1px solid var(--border);border-radius:10px;padding:12px 14px;font-family:var(--body);font-size:14px;color:var(--text);}
  .ask-form input:focus{border-color:var(--accent);}
  .ask-form button{background:var(--cta-grad);border:none;border-radius:10px;padding:0 20px;min-height:44px;font-family:var(--head);font-size:14px;letter-spacing:1px;color:var(--on-cta);cursor:pointer;}
  .ask-form button:disabled{background:#4a4a52;color:#E5E7EB;opacity:1;cursor:not-allowed;}
  .ask-ans{margin-top:14px;background:var(--card);border:1px solid var(--border);border-radius:10px;padding:14px 16px;color:var(--body-text);font-size:14px;white-space:pre-wrap;display:none;}
  .ask-ans.show{display:block;}
  .topnav{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 14px;}
  .topnav a{display:inline-flex;align-items:center;min-height:44px;padding:0 14px;border:1px solid var(--border);border-radius:999px;font-family:var(--head);font-size:13px;letter-spacing:1px;color:var(--text);text-decoration:none;background:var(--card);}
  .topnav a:hover{border-color:var(--accent);color:var(--accent);}
  .lsw-btn,.lsw-it{min-height:44px;}
  .ask-ans .who{font-family:var(--head);font-size:11px;letter-spacing:2px;color:var(--accent);margin-bottom:6px;}
`;

const HEAD = (lang, title, desc, ogTitle, ogDesc, glow, slug, langs) => `<!DOCTYPE html><html lang="${esc(lang)}"><head>
<meta charset="UTF-8"/><meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"/>
<meta property="og:title" content="${esc(ogTitle)}"/>
<meta property="og:description" content="${esc(ogDesc)}"/>
<meta property="og:image" content="https://clucknorris.app/cluck-norris-mascot.jpg"/>
<meta property="og:type" content="article"/>
<meta name="twitter:card" content="summary_large_image"/>
<link rel="canonical" href="https://clucknorris.app${urlFor(lang, slug)}"/>
${hreflangs(slug, langs)}
<link rel="icon" href="/cluck-norris-mascot.jpg"/>
<link rel="stylesheet" href="/theme.css"/>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Anton&family=Chakra+Petch:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${SHARED_CSS}${glow ? `:root{--glow:${glow}}` : ""}</style></head><body><a class="ck-skip" href="#main" data-i18n-skip="1">${esc(chrome(lang).skip)}</a><div class="wrap"><header><nav class="topnav" aria-label="${esc(chrome(lang).site)}"><a href="/">${esc(chrome(lang).home)}</a><a href="/school">${esc(chrome(lang).school)}</a><a href="/tools">${esc(chrome(lang).tools)}</a><a href="/ask-cluck">${esc(chrome(lang).ask)}</a></nav></header><main id="main" tabindex="-1" data-ck-skip-target>`;

const footer = (t, lang) => { const c = chrome(lang); return `<div class="disclaimer">${esc(t.disclaimer)}</div>
</main>
<footer class="ck-site-footer"><div class="footer-tag"><span aria-hidden="true">🐔</span> <a href="https://clucknorris.app">clucknorris.app</a> — SCHOOL OF CRYPTO HARD KNOCKS</div>
<nav aria-label="${esc(c.legal)}"><ul class="ck-legal-row">
<li><span class="ck-help-label">${esc(c.help)}</span> <a class="ck-mail" href="mailto:clucknorrisapp@gmail.com" translate="no">clucknorrisapp@gmail.com</a></li>
<li><a href="/privacy">${esc(c.privacy)}</a></li><li><a href="/terms">${esc(c.terms)}</a></li><li><a href="/accessibility">${esc(c.a11y)}</a></li>
</ul></nav></footer>
</div></body></html>`; };

function glowFrom(g) {
  const a = Array.isArray(g) && g[0] ? g[0] : "#FFB627";
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(a).replace("#", "").padStart(6, "0").slice(0, 6));
  if (!m) return "rgba(255,182,39,0.18)";
  return `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},0.18)`;
}

function bullets(arr) {
  return `<ul>${(arr || []).map((b) => `<li>${esc(b)}</li>`).join("")}</ul>`;
}
function paras(arr) {
  return (arr || []).map((p) => `<p>${esc(p)}</p>`).join("");
}

// Live-chart symbols — Binance USDT pairs (deepest liquidity + reliably on TradingView).
const TV_SYMBOL = {
  btc: "BINANCE:BTCUSDT", eth: "BINANCE:ETHUSDT", sol: "BINANCE:SOLUSDT", bnb: "BINANCE:BNBUSDT",
  xrp: "BINANCE:XRPUSDT", xlm: "BINANCE:XLMUSDT", ada: "BINANCE:ADAUSDT", doge: "BINANCE:DOGEUSDT",
  trx: "BINANCE:TRXUSDT", avax: "BINANCE:AVAXUSDT", link: "BINANCE:LINKUSDT", dot: "BINANCE:DOTUSDT",
  ton: "BINANCE:TONUSDT", ltc: "BINANCE:LTCUSDT", bch: "BINANCE:BCHUSDT", near: "BINANCE:NEARUSDT",
  sui: "BINANCE:SUIUSDT", apt: "BINANCE:APTUSDT",
};
const CHART_LABEL = { en: "Live Chart", es: "Gráfico en vivo", it: "Grafico dal vivo", pt: "Gráfico ao vivo", vi: "Biểu đồ trực tiếp", zh: "实时图表", hi: "लाइव चार्ट", ko: "실시간 차트", tr: "Canlı Grafik", id: "Grafik Langsung" };
function chartCard(a, lang) {
  const sym = TV_SYMBOL[a.slug];
  if (!sym) return "";
  const cfg = JSON.stringify({
    autosize: true, symbol: sym, interval: "D", timezone: "Etc/UTC", theme: "dark", style: "1",
    locale: "en", hide_side_toolbar: true, allow_symbol_change: false, save_image: false,
    backgroundColor: "rgba(20,21,26,1)", gridColor: "rgba(255,255,255,0.06)", support_host: "https://www.tradingview.com",
  });
  return `<div class="card"><h2>${esc(CHART_LABEL[lang] || CHART_LABEL.en)}</h2>
    <div class="tv-wrap" role="region" aria-label="${esc(CHART_LABEL[lang] || CHART_LABEL.en)}"><div class="tradingview-widget-container" style="height:100%;width:100%">
      <div class="tradingview-widget-container__widget" style="height:100%;width:100%"></div>
      <scr` + `ipt type="text/javascript" src="https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js" async>${cfg}</scr` + `ipt>
    </div></div></div>`;
}

function renderAssetPage(a, lang, langs) {
  lang = L[lang] ? lang : "en";
  langs = langs && langs.length ? langs : ["en"];
  const t = L[lang];
  const facts = (a.quickFacts || []).map(
    (row) => `<tr><th scope="row">${esc(row[0])}</th><td>${esc(row[1])}</td></tr>`
  ).join("");
  const timeline = (a.history || []).map(
    (h) => `<li><span class="yr">${esc(h.year)}</span>${esc(h.event)}</li>`
  ).join("");
  const relChips = (a._related || []).map(
    (r) => `<a class="chip" href="${urlFor(lang, r.slug)}">${esc(r.name)} (${esc(r.ticker)})</a>`
  ).join("") + `<a class="chip" href="${urlFor(lang, null)}">${esc(t.allChains)}</a>`;

  return HEAD(lang, t.title(a.name, a.ticker), t.desc(a.name, a.ticker), t.og(a.name, a.ticker), t.ogDesc(a.name), glowFrom(a.gradient), a.slug, langs) + `
  <div class="hero">
    <div class="brand-mini"><span aria-hidden="true">🐔</span> <a href="${urlFor(lang, null)}">CLUCK NORRIS — CRYPTO SCHOOL</a></div>
    <div class="hero-row">
      <div class="coin-badge"><img src="/learn-icons/${esc(a.slug)}.png" alt="" loading="lazy" onerror="this.replaceWith(document.createTextNode(${esc(JSON.stringify(a.ticker))}))"></div>
      <div class="hero-id"><h1>${esc(a.name)}</h1><div class="ticker">${esc(a.ticker)} · ${esc(a.category)}</div></div>
      <div class="hero-px">
        <div class="p" id="pxPrice">—</div>
        <div class="s"><span class="chg" id="pxChange">—</span> <span class="mc">· <span id="pxMcap">—</span> ${esc(t.mcap)}</span></div>
      </div>
    </div>
    <p class="tagline">${esc(a.tagline)}</p>
  </div>

  ${langSwitcher(lang, a.slug, langs)}
  ${chartCard(a, lang)}
  <div class="card"><h2>${esc(t.whatIs(a.name))}</h2>${paras(a.whatIsIt)}</div>
  <div class="card"><h2>${esc(t.how)}</h2>${paras(a.howItWorks && a.howItWorks.paragraphs)}${bullets(a.howItWorks && a.howItWorks.bullets)}</div>
  <div class="card"><h2>${esc(t.building)}</h2>${paras(a.building && a.building.paragraphs)}${bullets(a.building && a.building.bullets)}</div>
  <div class="card"><h2>${esc(t.facts)}</h2><table class="facts"><caption class="ck-sr-only">${esc(t.facts)}</caption><tbody>${facts}</tbody></table></div>
  <div class="card"><h2>${esc(t.eco)}</h2>${bullets(a.ecosystem)}</div>
  ${timeline ? `<div class="card"><h2>${esc(t.history)}</h2><ul class="timeline">${timeline}</ul></div>` : ""}
  <div class="risk"><h2>${esc(t.risks)}</h2>${bullets(a.risks)}</div>
  <div class="card"><h2>${esc(t.invest)}</h2>${bullets(a.howToInvest)}</div>

  <div class="ask">
    <h2 id="askHead"><span aria-hidden="true">🐔</span> ${esc(t.askTitle(a.name))}</h2>
    <div class="sub">${esc(t.askSub)}</div>
    <div class="ask-sugg">
      <button type="button" data-q="${esc(t.suggQ1(a.name))}">${esc(t.sugg1)}</button>
      <button type="button" data-q="${esc(t.suggQ2(a.name))}">${esc(t.sugg2)}</button>
      <button type="button" data-q="${esc(t.suggQ3(a.name))}">${esc(t.sugg3)}</button>
    </div>
    <form class="ask-form" id="askForm" autocomplete="off" aria-labelledby="askHead">
      <label class="ck-sr-only" for="askInput">${esc(t.askPlaceholder(a.name))}</label>
      <input id="askInput" type="text" maxlength="500" placeholder="${esc(t.askPlaceholder(a.name))}"/>
      <button type="submit" id="askBtn">${esc(t.askBtn)}</button>
    </form>
    <div class="ask-ans" id="askAns"><div class="who">CLUCK NORRIS</div><div id="askAnsText"></div></div>
    <div class="ck-sr-only" id="askLive" role="status" aria-live="polite"></div>
  </div>

  <div class="cta">
    <h2>${esc(t.ctaTitle)}</h2>
    <p>${esc(t.ctaBody(a.name))}</p>
    <div class="btn-row"><a class="btn" href="/">${esc(t.ctaSchool)}</a><a class="btn ghost" href="/tools">${esc(t.ctaTools)}</a></div>
    <div class="chips">${relChips}</div>
  </div>

  <script>
  (async function(){
    try{
      const r=await fetch('/api/asset-price?id=${encodeURIComponent(a.coingeckoId)}');
      const d=await r.json(); if(!d||d.price==null)return;
      const fmt=n=>n>=1e12?'$'+(n/1e12).toFixed(2)+'T':n>=1e9?'$'+(n/1e9).toFixed(1)+'B':n>=1e6?'$'+(n/1e6).toFixed(1)+'M':'$'+Number(n).toLocaleString();
      document.getElementById('pxPrice').textContent='$'+Number(d.price).toLocaleString(undefined,{maximumFractionDigits:d.price<1?6:2});
      var ce=document.getElementById('pxChange'); var c=Number(d.change24h||0);
      ce.textContent=(c>=0?'+':'')+c.toFixed(2)+'%'; ce.className='chg '+(c>=0?'green':'red');
      document.getElementById('pxMcap').textContent=d.mcap?fmt(d.mcap):'—';
    }catch(e){}
  })();

  (function(){
    var NAME=${JSON.stringify(a.name)}, TICK=${JSON.stringify(a.ticker)}, LANG=${JSON.stringify(lang)};
    var THINKING=${JSON.stringify(L[lang].thinking)}, DOWN=${JSON.stringify(L[lang].commsDown)}, ASKLBL=${JSON.stringify(L[lang].askBtn)};
    var form=document.getElementById('askForm'), input=document.getElementById('askInput'),
        btn=document.getElementById('askBtn'), ans=document.getElementById('askAns'), ansT=document.getElementById('askAnsText');
    var busy=false, live=document.getElementById('askLive');
    function ask(q){
      if(busy||!q||q.length<3)return; busy=true; btn.disabled=true; btn.textContent='…'; btn.setAttribute('aria-label',THINKING);
      ans.classList.add('show'); ansT.textContent=THINKING; live.textContent=THINKING;
      fetch('/api/ask-cluck',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({question:'Regarding '+NAME+' ('+TICK+'): '+q, context:NAME+' ('+TICK+') learn page', lang:LANG})})
        .then(function(r){return r.json();})
        .then(function(j){var m=(j&&j.success&&j.answer)?j.answer:((j&&j.error)||DOWN);ansT.textContent=m;live.textContent=m;})
        .catch(function(){ansT.textContent=DOWN;live.textContent=DOWN;})
        .finally(function(){busy=false;btn.disabled=false;btn.textContent=ASKLBL;btn.removeAttribute('aria-label');});
    }
    form.addEventListener('submit',function(e){e.preventDefault();var q=input.value.trim();if(q){input.value='';ask(q);}});
    Array.prototype.forEach.call(document.querySelectorAll('.ask-sugg button'),function(b){
      b.addEventListener('click',function(){var q=b.getAttribute('data-q');input.value=q;ask(q);});
    });
  })();
  </script>` + footer(t, lang);
}

function renderHub(assets, lang, langs) {
  lang = L[lang] ? lang : "en";
  langs = langs && langs.length ? langs : ["en"];
  const t = L[lang];
  const cards = assets.map((a) => `<a class="hub-card" href="${urlFor(lang, a.slug)}">
    <div class="b"><img src="/learn-icons/${esc(a.slug)}.png" alt="" loading="lazy" onerror="this.replaceWith(document.createTextNode(${esc(JSON.stringify(a.ticker))}))"></div>
    <div><div class="n">${esc(a.name)}</div><div class="t">${esc(a.ticker)}</div></div></a>`).join("");
  return HEAD(lang, t.hubTitle, t.hubDesc, t.hubH1, t.hubDesc, null, null, langs) + `
  <div class="hero">
    <div class="brand-mini"><span aria-hidden="true">🐔</span> CLUCK NORRIS — SCHOOL OF CRYPTO HARD KNOCKS</div>
    <h1 style="font-family:var(--head);font-size:34px;letter-spacing:2px;margin-top:6px;">${esc(t.hubH1)}</h1>
    <p class="tagline">${esc(t.hubTagline)}</p>
  </div>
  ${langSwitcher(lang, null, langs)}
  <div class="card"><h2>${esc(t.hubPick)}</h2><div class="hub-grid">${cards}</div></div>
  <div class="cta"><h2>${esc(t.hubCtaTitle)}</h2><p>${esc(t.hubCtaBody)}</p>
    <div class="btn-row"><a class="btn" href="/">${esc(t.ctaSchool)}</a><a class="btn ghost" href="/tools">${esc(t.ctaTools)}</a></div></div>` + footer(t, lang);
}

module.exports = { renderAssetPage, renderHub };
