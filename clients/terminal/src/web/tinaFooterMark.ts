// Giant TINA brand mark geometry for the CareMetric-style landing footer (viewBox 1440×354).
// Speech-bubble T icon on the left + bold geometric TINA wordmark bleeding off the bottom edge.

export const TINA_ICON_BUBBLE_PATH =
  "M120 44H268C304 44 334 74 334 110V226C334 262 304 292 268 292H186L120 342V292C84 292 54 262 54 226V110C54 74 84 44 120 44Z";

export const TINA_ICON_STEM_PATH =
  "M124 122H264M194 122V232";

export const TINA_WORDMARK_LETTERS: ReadonlyArray<{ id: string; d: string }> = [
  // T
  {
    id: "T",
    d: "M418 76H618V118H543V328H493V118H418V76Z",
  },
  // I
  {
    id: "I",
    d: "M662 76H714V328H662V76Z",
  },
  // N
  {
    id: "N",
    d: "M774 76H826L954 248V76H1004V328H952L824 156V328H774V76Z",
  },
  // A
  {
    id: "A",
    d: "M1170 76H1226L1342 328H1286L1258 264H1138L1110 328H1054L1170 76ZM1156 222H1240L1198 124L1156 222Z",
  },
];
