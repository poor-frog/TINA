/** Bilingual (EN / VI) editorial copy for TINA's pre-login landing & interactive Hero scene.
 *  Default locale is English (`en`); users can switch live between EN and VI in the header. */

export type LandingLang = "vi" | "en";

export type SceneBeatId = "minh" | "linh" | "tina-reply" | "lan";

export interface SceneBeatCopy {
  speaker: string;
  badge: string;
  text: string;
  sub: string;
  isAgent: boolean;
  botSeated: boolean;
  activeHumanBubble: 1 | 2 | 3 | null;
  posClass: "posMinh" | "posLinh" | "posJky" | "posBotSeated" | "posBotRight";
}

export interface LandingCopy {
  nav: {
    live: string;
    extension: string;
    how: string;
    useCases: string;
    privacy: string;
    faq: string;
    signIn: string;
    claimAdmin: string;
    toggleNav: string;
  };
  hero: {
    claimBadge: string;
    claimHeading: string;
    claimLead: string;
    titleLine1: string;
    titleSerif: string;
    titleMid: string;
    titleLine3Prefix: string;
    titleAccent: string;
    lead: string;
    googleCta: string;
    microsoftCta: string;
    secondaryCta: string;
    claimFoot: string;
    devNoticePrefix: string;
    devNoticeSuffix: string;
    noOAuthClaimNotice: string;
    noOAuthNotice: string;
    debugShow: string;
    debugHide: string;
    directHintClaim: string;
    directHintDebug: string;
    directSubmit: string;
    directSubmitAdmin: string;
    directSubmitting: string;
  };
  scene: {
    ariaLabel: string;
    imgAlt: string;
    callTina: string;
    joinTable: string;
    leaveTable: string;
    autoplayOn: string;
    autoplayPaused: string;
    demo: string;
    hotspots: {
      minh: string;
      seatedBot: string;
      linh: string;
      lan: string;
      rollingBotIn: string;
      rollingBotOut: string;
    };
    beats: Record<SceneBeatId, SceneBeatCopy>;
  };
  ticker: {
    label: string;
    pause: string;
    resume: string;
    items: string[];
  };
  live: {
    label: string;
    titleLead: string;
    titleSerif: string;
    sub: string;
    shellTitle: string;
    columns: { speaker: string; original: string; translation: string };
    pause: string;
    resume: string;
    voiceReply: string;
    lines: Array<{
      speaker: string;
      role?: string;
      originalLang?: LandingLang;
      time: string;
      primary: string;
      secondary: string;
      isAgent: boolean;
    }>;
    bullets: string[];
  };
  extension: {
    label: string;
    titleLead: string;
    titleSerif: string;
    sub: string;
    points: Array<{ tag: string; title: string; body: string }>;
    tabs: {
      bilingual: string;
      catchup: string;
      ask: string;
    };
    bilingualRows: Array<{ speaker: string; time: string; vi: string; en: string }>;
    catchupWindow: string;
    catchupSummary: string;
    catchupBullets: string[];
    askQuestion: string;
    askAnswer: string;
    askCitation: string;
    askWikiBtn: string;
    askWikiSaved: string;
  };
  how: {
    label: string;
    titleLine1: string;
    titleSerif: string;
    titleLine2Rest: string;
    sub: string;
    steps: [
      { kicker: string; title: string; body: string },
      { kicker: string; title: string; body: string },
      { kicker: string; title: string; body: string; wakePrompt: string },
    ];
    copy: string;
    copied: string;
    workflowHeading: string;
  };
  useCases: {
    label: string;
    titleLead: string;
    titleSerif: string;
    titleTail: string;
    sub: string;
    casesHeading: string;
    cases: Array<{ num: string; title: string; body: string }>;
  };
  privacy: {
    label: string;
    titleLead: string;
    titleSerif: string;
    sub: string;
    policyLink: string;
    cards: Array<{ tag: string; title: string; body: string }>;
    platformsLabel: string;
    platformsTitleLead: string;
    platformsTitleSerif: string;
    platformsTitleTail: string;
    platformsSub: string;
    leftColTitle: string;
    leftColItems: string[];
    rightColTitle: string;
    rightColItems: string[];
  };
  faq: {
    label: string;
    items: Array<{ q: string; a: string }>;
  };
  cta: {
    titleLine1: string;
    titleSerif: string;
    sub: string;
    primary: string;
    primaryClaim: string;
    backToTop: string;
  };
  footer: {
    tagline: string;
    col1: string;
    col2: string;
    col3: string;
    col3SignIn: string;
    col3Claim: string;
    col3AuthOptions: string;
    copyright: string;
    motto: string;
  };
}

export const LANDING_COPY: Record<LandingLang, LandingCopy> = {
  vi: {
    nav: {
      live: "Trực tiếp",
      extension: "Extension",
      how: "Cách dùng",
      useCases: "Ứng dụng",
      privacy: "Bảo mật",
      faq: "FAQ",
      signIn: "Đăng nhập",
      claimAdmin: "Khởi tạo Admin",
      toggleNav: "Mở menu điều hướng",
    },
    hero: {
      claimBadge: "Lần đăng nhập đầu tiên = Quản trị viên",
      claimHeading: "Thiết lập không gian TINA",
      claimLead:
        "Chưa có quản trị viên cho workspace này. Tài khoản đăng nhập đầu tiên sẽ thành Admin để chọn model AI, giọng nói và mời mọi người vào.",
      titleLine1: "Đồng đội AI",
      titleSerif: "biết nghe, dịch",
      titleMid: " và",
      titleLine3Prefix: "trả lời ",
      titleAccent: "ngay trong họp.",
      lead: "Xem transcript Việt – Anh trực tiếp trên Google Meet, Zoom và Teams. Khi bật trợ lý giọng nói, cứ gọi “Tina ơi” để hỏi ngay trong phòng.",
      googleCta: "Tiếp tục với Google",
      microsoftCta: "Tiếp tục với Microsoft",
      secondaryCta: "Xem TINA hoạt động",
      claimFoot: "Màn hình khởi tạo này sẽ tự ẩn sau khi đã có quản trị viên.",
      devNoticePrefix: "Chế độ kiểm thử nội bộ — chỉ hỗ trợ email @example.test. Thêm ",
      devNoticeSuffix: " để bật đăng nhập OAuth.",
      noOAuthClaimNotice: "Hãy cấu hình Google hoặc Microsoft OAuth để đăng nhập. Đăng nhập thử không mật khẩu bị tắt ngoài môi trường dev.",
      noOAuthNotice: "Hệ thống chưa cấu hình nhà cung cấp OAuth. Hãy bật Google hoặc Microsoft OAuth trên máy chủ.",
      debugShow: "Đăng nhập thử (@example.test)",
      debugHide: "Ẩn đăng nhập thử",
      directHintClaim: "Email — sử dụng địa chỉ @example.test (chỉ dành cho môi trường dev).",
      directHintDebug: "Đăng nhập kiểm thử — sử dụng địa chỉ @example.test.",
      directSubmit: "Đăng nhập",
      directSubmitAdmin: "Đăng nhập quyền Admin",
      directSubmitting: "Đang đăng nhập…",
    },
    scene: {
      ariaLabel: "Minh họa tương tác cảnh họp cùng TINA",
      imgAlt: "Minh họa nét vẽ tay trợ lý AI lăn ghế tham gia bàn họp cùng đội ngũ",
      callTina: "Xem TINA trả lời",
      joinTable: "Vào bàn họp",
      leaveTable: "Rời bàn",
      autoplayOn: "Tự động",
      autoplayPaused: "Tạm dừng",
      demo: "Hội thoại minh họa",
      hotspots: {
        minh: "Xem câu hỏi của Minh",
        seatedBot: "Xem TINA Agent tổng hợp",
        linh: "Linh gọi Tina ơi",
        lan: "Lan chốt lưu Wiki song ngữ",
        rollingBotIn: "Cho TINA lăn ghế vào bàn họp",
        rollingBotOut: "Cho TINA rời khỏi bàn họp",
      },
      beats: {
        minh: {
          speaker: "Minh · Product",
          badge: "09:40 · VI",
          text: "Khách Enterprise muốn chốt lịch rollout Q4 trước thứ 6.",
          sub: "Enterprise client wants the Q4 rollout locked before Friday.",
          isAgent: false,
          botSeated: false,
          activeHumanBubble: 1,
          posClass: "posMinh",
        },
        linh: {
          speaker: "Linh · Ops",
          badge: "GỌI GIỌNG NÓI",
          text: "“Tina ơi, tuần trước team chốt mấy đầu mục rồi?”",
          sub: "TINA đang nghe…",
          isAgent: false,
          botSeated: true,
          activeHumanBubble: 2,
          posClass: "posLinh",
        },
        "tina-reply": {
          speaker: "TINA Agent",
          badge: "TRẢ LỜI · VOICE TTS",
          text: "Tuần trước nhóm chốt 2 mục: thứ 4 gửi đánh giá bảo mật, tuần sau mở thử song ngữ cho 20 bạn.",
          sub: "2 nguồn · Trích từ cuộc họp 18/11",
          isAgent: true,
          botSeated: true,
          activeHumanBubble: null,
          posClass: "posBotSeated",
        },
        lan: {
          speaker: "Lan · Lead",
          badge: "09:41 · VI + EN",
          text: "Chuẩn rồi, đẩy bản song ngữ này vào Wiki khách hàng luôn nhé!",
          sub: "Đã lưu vào Wiki nhóm ✓",
          isAgent: false,
          botSeated: true,
          activeHumanBubble: 3,
          posClass: "posJky",
        },
      },
    },
    ticker: {
      label: "Điểm nổi bật của TINA",
      pause: "Tạm dừng thanh chữ chạy",
      resume: "Tiếp tục thanh chữ chạy",
      items: [
        "GOOGLE MEET",
        "ZOOM",
        "MICROSOFT TEAMS",
        "DỊCH SONG NGỮ VI + EN",
        "TRỢ LÝ GIỌNG NÓI “TINA ƠI”",
        "CHROME EXTENSION",
        "BẮT KỊP 60 GIÂY",
        "BẢO MẬT DOANH NGHIỆP",
      ],
    },
    live: {
      label: "Trong cuộc họp",
      titleLead: "Nghe rõ ai nói gì — ",
      titleSerif: "và hỏi TINA thành tiếng.",
      sub: "Xem đoạn hội thoại mẫu với tên người nói, bản dịch tiếng Anh và cách TINA hiển thị nguồn cho câu trả lời.",
      shellTitle: "Transcript Việt – Anh",
      columns: { speaker: "Người nói", original: "Nguyên văn", translation: "Bản dịch" },
      pause: "Tạm dừng hội thoại mẫu",
      resume: "Tiếp tục hội thoại mẫu",
      voiceReply: "Trả lời bằng giọng nói",
      lines: [
        {
          speaker: "Minh Nguyễn",
          role: "Product Lead",
          originalLang: "vi",
          time: "09:40:12",
          primary: "Mình cần chốt lại tiến độ bản phát hành Q4 và phần đánh giá bảo mật cho đối tác Singapore trước thứ 6.",
          secondary: "We need to lock the Q4 release timeline and security review for our Singapore partner by Friday.",
          isAgent: false,
        },
        {
          speaker: "Linh Hoàng",
          role: "Operations",
          originalLang: "vi",
          time: "09:40:38",
          primary: "Tina ơi, nhắc lại 2 cam kết tuần trước mình đã thống nhất với đối tác giúp cả nhóm nhé.",
          secondary: "Tina, remind the team of the two commitments we agreed on with the partner last week.",
          isAgent: false,
        },
        {
          speaker: "TINA Agent",
          time: "09:40:44",
          primary:
            "Tuần trước nhóm đã chốt 2 cam kết: hoàn tất đánh giá bảo mật vào thứ 4 và triển khai chạy thử song ngữ cho 20 nhân sự vận hành trong tuần tới.",
          secondary: "Nguồn (2): Đoạn 09:40:12 và biên bản 18/11",
          isAgent: true,
        },
        {
          speaker: "Daniel Lee",
          role: "Partner",
          originalLang: "en",
          time: "09:41:02",
          primary: "Exact match — please save this summary and action list straight to our shared workspace.",
          secondary: "Chính xác — nhờ lưu bản tóm tắt và danh sách đầu việc này thẳng vào không gian làm việc chung nhé.",
          isAgent: false,
        },
      ],
      bullets: [
        "Talk Time: thời lượng, tốc độ và tỉ lệ phát biểu theo người nói",
        "Bản dịch Việt – Anh theo cụm câu",
        "Trả lời bằng giọng nói kèm nguồn khi có",
        "Trong cuộc họp đã ghi, chọn dòng thoại để nghe lại từ mốc đó",
      ],
    },
    extension: {
      label: "TINA Chrome Extension",
      titleLead: "Mở ngay trong Google Meet, ",
      titleSerif: "khỏi chuyển tab.",
      sub: "Khung side panel nằm gọn cạnh màn hình Meet để bạn đọc phụ đề song ngữ, bắt kịp 60 giây vừa qua và hỏi TINA ngay lúc đang họp.",
      points: [
        {
          tag: "SONG NGỮ",
          title: "Phụ đề Việt – Anh ngay cạnh video",
          body: "Gom trọn từng câu của mỗi người nói, tách dòng tiếng Việt và tiếng Anh để liếc nhanh là hiểu.",
        },
        {
          tag: "60 GIÂY",
          title: "Bắt kịp 60 giây vừa trôi qua",
          body: "Vừa rời bàn hoặc lỡ mất một đoạn? Bấm một cái để tóm gọn 1 phút gần nhất kèm phút giây cụ thể.",
        },
        {
          tag: "ASK TINA",
          title: "Hỏi ngay & lưu về Wiki trong 1 bấm",
          body: "Hỏi theo transcript và tài liệu nhóm đang có, mở câu gốc để kiểm tra lại rồi đẩy thẳng sang trang Wiki.",
        },
        {
          tag: "AN TOÀN",
          title: "Không xin mic hay thu âm trình duyệt",
          body: "Extension không đụng micro hay âm thanh tab, chỉ đọc dữ liệu đã phân quyền từ TINA Bot.",
        },
      ],
      tabs: {
        bilingual: "Song ngữ",
        catchup: "Bắt kịp",
        ask: "Ask TINA",
      },
      bilingualRows: [
        {
          speaker: "Minh Nguyễn",
          time: "09:40",
          vi: "Bản Q4 mình ưu tiên bật họp song ngữ cho team đối tác trước.",
          en: "For Q4, let’s ship bilingual meetings for our partner teams first.",
        },
        {
          speaker: "Daniel Lee",
          time: "09:41",
          vi: "Thứ 4 có bản đánh giá bảo mật là bên mình bật chạy luôn.",
          en: "Once the security review lands Wednesday, we can flip it on right away.",
        },
      ],
      catchupWindow: "Từ 09:40:02 – 09:41:02 · Transcript đã chốt",
      catchupSummary: "Team đang chốt điều kiện để chạy gói Enterprise Q4 với đối tác Singapore:",
      catchupBullets: [
        "Thứ 4: Linh gửi bản đánh giá bảo mật và bảng phân quyền.",
        "Tuần sau: Mở chạy thử song ngữ cho 20 bạn bên vận hành.",
        "Trạng thái: Đối tác chốt mốc thứ 6 nếu nhận đủ hồ sơ bảo mật.",
      ],
      askQuestion: "Đối tác cần gì để bật chạy vào thứ 6?",
      askAnswer: "Cần bản đánh giá bảo mật vào thứ 4 và danh sách 20 tài khoản chạy thử song ngữ.",
      askCitation: "2 nguồn · 09:40:12 (Minh Nguyễn) · 09:41:02 (Daniel Lee)",
      askWikiBtn: "Lưu vào Wiki",
      askWikiSaved: "Đã lưu thử vào Wiki",
    },
    how: {
      label: "Thiết lập",
      titleLine1: "Đăng nhập Google một chạm.",
      titleSerif: "TINA",
      titleLine2Rest: " vào phòng ngay.",
      sub: "Đăng nhập, kiểm tra model AI đang bật rồi gửi TINA vào cuộc họp.",
      steps: [
        {
          kicker: "ĐĂNG NHẬP",
          title: "Mở sổ cuộc họp của bạn.",
          body: "Đăng nhập xong là có ngay danh sách cuộc họp. Xem lịch sắp tới từ Google Calendar (chỉ đọc) hoặc link ICS của Outlook.",
        },
        {
          kicker: "CHỌN AI",
          title: "Chọn model AI & giọng nói.",
          body: "Xem và đổi model AI, công cụ nhận dạng giọng nói ngay trong mục Cài đặt.",
        },
        {
          kicker: "VÀO HỌP",
          title: "Gửi TINA vào họp & hỏi trực tiếp.",
          body: "Dán link Google Meet, Zoom, Teams hoặc bấm Gửi Bot từ Chrome Extension. Cần nhắc lại gì cứ gọi:",
          wakePrompt: "Tina ơi, tuần trước mình chốt gì rồi?",
        },
      ],
      copy: "Sao chép",
      copied: "Đã chép",
      workflowHeading: "Từ lời nói trong họp thành tài liệu Knowledge",
    },
    useCases: {
      label: "Công cụ cuộc họp",
      titleLead: "Theo sát cả ",
      titleSerif: "trước, trong và sau",
      titleTail: " cuộc họp.",
      sub: "Xem transcript lúc đang gọi, họp xong có sẵn quyết định và đầu việc trong TINA.",
      casesHeading: "Dùng trong những buổi họp nào?",
      cases: [
        {
          num: "01 / ĐỐI TÁC QUỐC TẾ",
          title: "Họp Việt – Anh khỏi phải dừng lại dịch",
          body: "Người nói tiếng Việt, người nói tiếng Anh vẫn theo kịp nhau nhờ phụ đề dịch theo từng câu và biên bản song ngữ sau họp.",
        },
        {
          num: "02 / SẢN PHẨM & KỸ THUẬT",
          title: "Standup, review xong có ngay quyết định trên Wiki",
          body: "Từng quyết định, vướng mắc và đầu việc đều gắn kèm câu nói gốc để sprint sau mở lại là thấy ngay.",
        },
        {
          num: "03 / KINH DOANH & CSKH",
          title: "Không quên những gì đã hứa với khách",
          body: "Đang gọi mà cần nhớ lại chốt cũ cứ gọi “Tina ơi”. Tắt máy xong nháp sẵn email follow-up và checklist bàn giao.",
        },
        {
          num: "04 / QUẢN LÝ & VẬN HÀNH",
          title: "Vào trễ vẫn bắt kịp trong 1 phút",
          body: "Bấm Bắt kịp 60 giây khi vào muộn, xem nhanh tóm tắt, tỉ lệ phát biểu và cài Routines gửi báo cáo định kỳ.",
        },
      ],
    },
    privacy: {
      label: "Dữ liệu & quyền truy cập",
      titleLead: "Dữ liệu họp nằm trọn trong ",
      titleSerif: "hạ tầng của bạn.",
      sub: "Quản trị viên chọn nơi lưu file ghi âm, transcript và Wiki. Ai được xem gì đi theo đúng quyền sở hữu và chia sẻ.",
      policyLink: "Chính sách quyền riêng tư",
      cards: [
        {
          tag: "A / HẠ TẦNG RIÊNG",
          title: "Lưu ở kho do Admin cấu hình",
          body: "Ghi âm, transcript và Wiki đều nằm trong database và storage thuộc bản triển khai của đội ngũ.",
        },
        {
          tag: "B / BẢO VỆ KHÓA & PHIÊN",
          title: "API key không bao giờ ra trình duyệt",
          body: "Khóa model AI, phiên OAuth và token dịch vụ nằm hoàn toàn trên server, không lộ sang phía trình duyệt.",
        },
        {
          tag: "C / PHÂN QUYỀN RÕ RÀNG",
          title: "Ai được chia sẻ mới xem được transcript",
          body: "Mặc định chỉ chủ cuộc họp mở được biên bản; các thành viên khác xem theo đúng quyền được cấp.",
        },
      ],
      platformsLabel: "Tích hợp",
      platformsTitleLead: "Chạy ngay với ",
      platformsTitleSerif: "app họp & model AI",
      platformsTitleTail: " team đang dùng.",
      platformsSub: "Hỗ trợ các ứng dụng họp quen thuộc và cho phép đổi nhà cung cấp AI hoặc giọng nói ngay trong Cài đặt.",
      leftColTitle: "NỀN TẢNG HỌP & GIAO DIỆN",
      leftColItems: [
        "Google Meet (+ Chrome Extension)",
        "Zoom",
        "Microsoft Teams",
        "TINA Web Workspace",
        "Google Calendar (chỉ đọc) · Outlook qua ICS",
        "TINA Developer Terminal (Quản trị)",
      ],
      rightColTitle: "MÔ HÌNH AI & GIỌNG NÓI HỖ TRỢ",
      rightColItems: [
        "ChatGPT Plan (Đăng nhập OAuth)",
        "Claude / Anthropic",
        "Google Gemini & AWS Bedrock",
        "DeepSeek, Groq & Gateway nội bộ",
        "Nhận dạng giọng nói song ngữ VI / EN",
        "Đọc phản hồi bằng giọng Việt & Anh",
      ],
    },
    faq: {
      label: "Câu hỏi thường gặp",
      items: [
        {
          q: "Bắt đầu dùng TINA thế nào?",
          a: "Bấm “Tiếp tục với Google” (hoặc Microsoft nếu tổ chức bật). Trên hệ thống mới cài chưa có quản trị viên, tài khoản đăng nhập đầu tiên sẽ thành Admin để thiết lập cho cả team.",
        },
        {
          q: "Mọi người trong phòng có thấy TINA Bot không?",
          a: "Có. TINA Bot vào phòng với tên hiển thị rõ trong danh sách thành viên, chờ chủ phòng duyệt và có thể mời ra bất cứ lúc nào.",
        },
        {
          q: "Trợ lý giọng nói “Tina ơi” có hay bịa thông tin không?",
          a: "TINA dựa vào transcript và tài liệu bạn có quyền truy cập. Đôi khi câu trả lời vẫn có thể thiếu ngữ cảnh hoặc nhầm, nên bạn cứ mở mục Nguồn đi kèm để đối chiếu câu gốc.",
        },
        {
          q: "File ghi âm và biên bản cuộc họp lưu ở đâu?",
          a: "Bản ghi, transcript và Wiki nằm trong kho lưu trữ do quản trị viên cấu hình. Khi bạn bật dịch vụ AI bên ngoài, TINA sẽ gửi phần ngữ cảnh cần thiết sang nhà cung cấp đó để xử lý.",
        },
        {
          q: "Mình dùng tài khoản ChatGPT Plan hoặc API key riêng được không?",
          a: "Vào Cài đặt → AI Models & Transcription để xem các nhà cung cấp Admin đã bật. Riêng kết nối ChatGPT Plan từ trình duyệt chỉ có trên bản chạy local.",
        },
      ],
    },
    cta: {
      titleLine1: "Thử TINA cho cuộc họp",
      titleSerif: "tiếp theo?",
      sub: "Đăng nhập để theo dõi phụ đề song ngữ, hỏi “Tina ơi” ngay trong phòng và giữ toàn bộ biên bản trong Wiki nhóm.",
      primary: "Đăng nhập vào TINA",
      primaryClaim: "Khởi tạo quyền quản trị viên",
      backToTop: "Về đầu trang ↑",
    },
    footer: {
      tagline:
        "Trợ lý họp song ngữ Việt – Anh có giọng nói trực tiếp và hạ tầng lưu trữ riêng cho Google Meet, Zoom và Microsoft Teams.",
      col1: "Sản phẩm",
      col2: "Tin cậy & Tích hợp",
      col3: "Không gian làm việc",
      col3SignIn: "Đăng nhập",
      col3Claim: "Thiết lập hệ thống",
      col3AuthOptions: "Tùy chọn đăng nhập",
      copyright: "© 2026 TINA — Self-hosted AI meeting teammate.",
      motto: "Họp song ngữ rõ ràng, giữ dữ liệu tại chỗ.",
    },
  },

  en: {
    nav: {
      live: "Live Voice",
      extension: "Extension",
      how: "How it works",
      useCases: "Use cases",
      privacy: "Privacy",
      faq: "FAQ",
      signIn: "Sign in",
      claimAdmin: "Claim admin",
      toggleNav: "Toggle navigation",
    },
    hero: {
      claimBadge: "First sign-in = administrator",
      claimHeading: "Set up your instance",
      claimLead:
        "This TINA instance has no administrator yet. The first sign-in becomes the admin to configure AI models, speech transcription, and invite teammates.",
      titleLine1: "An AI teammate",
      titleSerif: "that listens, translates",
      titleMid: " &",
      titleLine3Prefix: "speaks ",
      titleAccent: "in the room.",
      lead: "Follow Vietnamese and English transcripts on Google Meet, Zoom, and Teams. Say “Tina ơi” to ask a question when the voice assistant is enabled.",
      googleCta: "Continue with Google",
      microsoftCta: "Continue with Microsoft",
      secondaryCta: "See TINA in action",
      claimFoot: "This claim screen disappears once an administrator exists.",
      devNoticePrefix: "Development test mode — sign-in is limited to @example.test addresses. Add ",
      devNoticeSuffix: " to enable OAuth.",
      noOAuthClaimNotice: "Configure Google or Microsoft OAuth to sign in. Passwordless test login is disabled outside development.",
      noOAuthNotice: "No OAuth provider is configured on this TINA instance yet. Enable Google or Microsoft OAuth on your server.",
      debugShow: "Debug sign-in (@example.test)",
      debugHide: "Hide debug sign-in",
      directHintClaim: "Email — use an @example.test address (development only).",
      directHintDebug: "Debug login — use an @example.test address.",
      directSubmit: "Sign in",
      directSubmitAdmin: "Sign in as admin",
      directSubmitting: "Signing in…",
    },
    scene: {
      ariaLabel: "Interactive TINA meeting illustration",
      imgAlt: "Hand-drawn illustration of an AI meeting teammate rolling up to a conference table",
      callTina: "See TINA reply",
      joinTable: "Join table",
      leaveTable: "Step back",
      autoplayOn: "Autoplay",
      autoplayPaused: "Paused",
      demo: "Sample conversation",
      hotspots: {
        minh: "Read Minh’s question about the Q4 launch",
        seatedBot: "Trigger TINA Agent summary",
        linh: "Linh says “Tina ơi”",
        lan: "Lan saves the bilingual Wiki note",
        rollingBotIn: "Roll TINA bot up to the table",
        rollingBotOut: "Move TINA bot back from table",
      },
      beats: {
        minh: {
          speaker: "Minh · Product",
          badge: "09:40 · VI",
          text: "Enterprise client wants the Q4 rollout locked before Friday.",
          sub: "Khách Enterprise muốn chốt lịch rollout Q4 trước thứ 6.",
          isAgent: false,
          botSeated: false,
          activeHumanBubble: 1,
          posClass: "posMinh",
        },
        linh: {
          speaker: "Linh · Ops",
          badge: "WAKE WORD",
          text: "“Tina ơi, what did we agree on last week?”",
          sub: "TINA is listening…",
          isAgent: false,
          botSeated: true,
          activeHumanBubble: 2,
          posClass: "posLinh",
        },
        "tina-reply": {
          speaker: "TINA Agent",
          badge: "SPOKEN · VOICE TTS",
          text: "Two items from last week: send the security review Wednesday and start the 20-seat bilingual pilot.",
          sub: "2 sources · Cited from the Nov 18 call",
          isAgent: true,
          botSeated: true,
          activeHumanBubble: null,
          posClass: "posBotSeated",
        },
        lan: {
          speaker: "Lan · Lead",
          badge: "09:41 · VI + EN",
          text: "Perfect — drop the bilingual summary into the client Wiki.",
          sub: "Saved to team Wiki ✓",
          isAgent: false,
          botSeated: true,
          activeHumanBubble: 3,
          posClass: "posJky",
        },
      },
    },
    ticker: {
      label: "TINA highlights",
      pause: "Pause highlights",
      resume: "Resume highlights",
      items: [
        "GOOGLE MEET",
        "ZOOM",
        "MICROSOFT TEAMS",
        "BILINGUAL VI + EN",
        "“TINA ƠI” VOICE AGENT",
        "CHROME EXTENSION",
        "60-SECOND CATCH-UP",
        "ENTERPRISE PRIVACY",
      ],
    },
    live: {
      label: "In the meeting",
      titleLead: "Know who said what — ",
      titleSerif: "and ask TINA out loud.",
      sub: "Explore a sample conversation with speaker labels, Vietnamese and English transcripts, and an example of how TINA cites its sources.",
      shellTitle: "Vietnamese and English transcript",
      columns: { speaker: "Speaker", original: "Original", translation: "Translation" },
      pause: "Pause sample conversation",
      resume: "Resume sample conversation",
      voiceReply: "Spoken reply",
      lines: [
        {
          speaker: "Minh Nguyen",
          role: "Product Lead",
          originalLang: "vi",
          time: "09:40:12",
          primary: "Mình cần chốt lại tiến độ bản phát hành Q4 và phần đánh giá bảo mật cho đối tác Singapore trước thứ 6.",
          secondary: "We need to lock the Q4 release timeline and security review for our Singapore partner by Friday.",
          isAgent: false,
        },
        {
          speaker: "Linh Hoang",
          role: "Operations",
          originalLang: "vi",
          time: "09:40:38",
          primary: "Tina ơi, nhắc lại 2 cam kết tuần trước mình đã thống nhất với đối tác giúp cả nhóm nhé.",
          secondary: "Tina, remind the team of the two commitments we agreed on with the partner last week.",
          isAgent: false,
        },
        {
          speaker: "TINA Agent",
          time: "09:40:44",
          primary:
            "Last week the team locked two commitments: deliver the security assessment on Wednesday and launch a 20-seat bilingual pilot next week.",
          secondary: "Sources (2): 09:40:12 and the Nov 18 meeting notes",
          isAgent: true,
        },
        {
          speaker: "Daniel Lee",
          role: "Partner",
          originalLang: "en",
          time: "09:41:02",
          primary: "Exact match — please save this summary and action list straight to our shared workspace.",
          secondary: "Chính xác — nhờ lưu bản tóm tắt và danh sách đầu việc này thẳng vào không gian làm việc chung nhé.",
          isAgent: false,
        },
      ],
      bullets: [
        "Talk Time: duration, pace, and speaking share by speaker",
        "Vietnamese and English translation by phrase",
        "Voice replies with sources when available",
        "In a recorded meeting, select a line to replay from that timestamp",
      ],
    },
    extension: {
      label: "TINA Chrome Extension",
      titleLead: "Right inside Google Meet, ",
      titleSerif: "no tab switching.",
      sub: "A compact side panel sits beside your Google Meet call so you can read bilingual captions, catch up on the last minute, and ask TINA without leaving the room.",
      points: [
        {
          tag: "BILINGUAL",
          title: "Live VI + EN side panel in Meet",
          body: "Groups each speaker’s full sentences so the original speech and English translation are easy to scan.",
        },
        {
          tag: "60 SECONDS",
          title: "One-click 60-second catch-up",
          body: "Stepped away or lost the thread? Summarize the last minute with timestamps in a single click.",
        },
        {
          tag: "ASK TINA",
          title: "Ask in context & save to Wiki",
          body: "Ask questions across the transcript and linked docs, check the exact quote, and send the answer to your team Wiki.",
        },
        {
          tag: "NO CAPTURE",
          title: "No mic or tab audio permissions",
          body: "The extension never records your browser. It only shows authorized data streamed from TINA Bot.",
        },
      ],
      tabs: {
        bilingual: "Bilingual",
        catchup: "Catch up",
        ask: "Ask TINA",
      },
      bilingualRows: [
        {
          speaker: "Minh Nguyen",
          time: "09:40",
          vi: "Bản Q4 mình ưu tiên bật họp song ngữ cho team đối tác trước.",
          en: "For Q4, let’s ship bilingual meetings for our partner teams first.",
        },
        {
          speaker: "Daniel Lee",
          time: "09:41",
          vi: "Thứ 4 có bản đánh giá bảo mật là bên mình bật chạy luôn.",
          en: "Once the security review lands Wednesday, we can flip it on right away.",
        },
      ],
      catchupWindow: "09:40:02 – 09:41:02 · Confirmed transcript",
      catchupSummary: "Team is confirming what’s needed to launch the Q4 Singapore pilot:",
      catchupBullets: [
        "Wednesday: Linh sends the security review and access matrix.",
        "Next week: 20-seat bilingual pilot starts with ops.",
        "Status: Partner is good for Friday sign-off once the security pack arrives.",
      ],
      askQuestion: "What does our partner need before Friday sign-off?",
      askAnswer: "The security review by Wednesday and the 20-seat bilingual pilot roster.",
      askCitation: "2 sources · 09:40:12 (Minh Nguyen) · 09:41:02 (Daniel Lee)",
      askWikiBtn: "Save to Wiki",
      askWikiSaved: "Saved to Wiki (demo)",
    },
    how: {
      label: "Setup",
      titleLine1: "One Google sign-in.",
      titleSerif: "TINA",
      titleLine2Rest: " is in your meeting.",
      sub: "Sign in, check which models are enabled, and send TINA into a call.",
      steps: [
        {
          kicker: "SIGN IN",
          title: "Open your meeting workspace.",
          body: "Sign in to see your meetings. Pull upcoming calls from Google Calendar (read-only) or an Outlook ICS feed.",
        },
        {
          kicker: "MODELS",
          title: "Pick your AI & speech stack.",
          body: "Check Settings to see or switch the AI models and speech providers enabled for your team.",
        },
        {
          kicker: "JOIN CALL",
          title: "Send TINA & ask out loud.",
          body: "Paste a Google Meet, Zoom, or Teams link, or click Send Bot in Chrome Extension. Need a quick recall? Just ask:",
          wakePrompt: "Tina ơi, what did we agree on last week?",
        },
      ],
      copy: "Copy",
      copied: "Copied",
      workflowHeading: "From live transcript to team Knowledge",
    },
    useCases: {
      label: "Meeting tools",
      titleLead: "One teammate ",
      titleSerif: "before, during & after",
      titleTail: " the call.",
      sub: "Read live captions during the call, then review decisions and follow-ups in TINA.",
      casesHeading: "Where teams use TINA",
      cases: [
        {
          num: "01 / GLOBAL PARTNERS",
          title: "VI + EN calls without pausing to translate",
          body: "Folks can speak Vietnamese or English and still follow each other in real time, with a bilingual recap waiting after the call.",
        },
        {
          num: "02 / PRODUCT & ENGINEERING",
          title: "Standups & reviews linked straight to the Wiki",
          body: "Decisions, blockers, and tasks point back to the exact spoken quote so nothing disappears between sprints.",
        },
        {
          num: "03 / SALES & CUSTOMER SUCCESS",
          title: "Remember every client commitment",
          body: "Ask “Tina ơi” mid-call what you promised last week, then draft the follow-up email and handoff checklist right after hanging up.",
        },
        {
          num: "04 / LEADERSHIP & OPS",
          title: "Join late and catch up in 60 seconds",
          body: "Use 60-second catch-up when jumping between calls, check Talk Time and summaries, or schedule recurring digest Routines.",
        },
      ],
    },
    privacy: {
      label: "Data and access",
      titleLead: "Your meetings stay ",
      titleSerif: "under your control.",
      sub: "Your admin picks where recordings, transcripts, and Wiki docs live. Access follows ownership and sharing permissions.",
      policyLink: "Privacy Policy",
      cards: [
        {
          tag: "A / PRIVATE INFRA",
          title: "Storage configured by your admin",
          body: "Recordings, transcripts, and team Wikis live in the database and storage your deployment controls.",
        },
        {
          tag: "B / SERVER-SIDE KEYS",
          title: "Keys never touch the browser",
          body: "LLM API keys, OAuth sessions, and service tokens stay on your server — never shipped to client JavaScript.",
        },
        {
          tag: "C / PRIVATE BY DEFAULT",
          title: "Transcripts follow sharing permissions",
          body: "Only the meeting owner and people granted access can open a transcript.",
        },
      ],
      platformsLabel: "Integrations",
      platformsTitleLead: "Works with the ",
      platformsTitleSerif: "tools & models",
      platformsTitleTail: " your team already uses.",
      platformsSub: "Joins your daily meeting apps and lets you switch AI or speech providers anytime in Settings.",
      leftColTitle: "MEETING PLATFORMS & CLIENTS",
      leftColItems: [
        "Google Meet (+ Chrome Extension)",
        "Zoom",
        "Microsoft Teams",
        "TINA Web Workspace",
        "Read-only Google Calendar · Outlook via ICS",
        "TINA Developer Terminal (Admin)",
      ],
      rightColTitle: "SUPPORTED AI & SPEECH ENGINES",
      rightColItems: [
        "ChatGPT Plan (OAuth Sign-in)",
        "Claude / Anthropic",
        "Google Gemini & AWS Bedrock",
        "DeepSeek, Groq & Custom Gateways",
        "Live Bilingual VI / EN Transcription",
        "Vietnamese & English Voice TTS",
      ],
    },
    faq: {
      label: "Frequently asked questions",
      items: [
        {
          q: "How do I sign in to TINA?",
          a: "Click “Continue with Google” (or Microsoft if your org turns it on). On a fresh install with no admin yet, the first account to sign in becomes the admin.",
        },
        {
          q: "Can everyone in the call see TINA Bot?",
          a: "Yes. TINA Bot joins with a visible name in the participant list, waits for the host to admit it, and can be removed anytime.",
        },
        {
          q: "Can the “Tina ơi” voice assistant get things wrong?",
          a: "TINA answers from the transcript and docs you can access. Replies can still be wrong or miss context, so open Sources whenever available to check the original quote.",
        },
        {
          q: "Where are recordings and transcripts stored?",
          a: "Recordings, transcripts, and Wiki docs sit in the storage your admin configured. If an external AI provider is enabled, TINA sends it only the context needed to run the request.",
        },
        {
          q: "Can I use my own ChatGPT Plan or AI API keys?",
          a: "Settings → AI Models & Transcription shows the providers your admin has enabled. Browser ChatGPT Plan sign-in is available on local installs.",
        },
      ],
    },
    cta: {
      titleLine1: "Try TINA in your",
      titleSerif: "next meeting?",
      sub: "Sign in to follow VI and EN transcripts live, ask TINA out loud, and keep every recap in your team Wiki.",
      primary: "Sign in to TINA",
      primaryClaim: "Claim administrator access",
      backToTop: "Back to top ↑",
    },
    footer: {
      tagline:
        "Bilingual VI + EN AI meeting teammate with live voice answers and self-hosted storage for Google Meet, Zoom, and Microsoft Teams.",
      col1: "Product",
      col2: "Trust & Integrations",
      col3: "Workspace",
      col3SignIn: "Sign in",
      col3Claim: "Set up instance",
      col3AuthOptions: "Sign-in options",
      copyright: "© 2026 TINA — Self-hosted AI meeting teammate.",
      motto: "Clear bilingual calls. Your own storage.",
    },
  },
};
