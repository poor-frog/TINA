"use client";
/** Bespoke Modern Oriental SVG icons for TINA's Tết Nguyên Đán Đinh Mùi 2027 theme.
 *  Hand-crafted, lightweight inline vectors — zero external runtime dependencies. */
import { useId, type SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

/** Đèn lồng Hội An tối giản — đỏ son trầm + khung & tua rua vàng đồng. */
export function TetLanternIcon({ size = 18, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 1.8v2.4" stroke="#B45309" strokeWidth="1.4" strokeLinecap="round" />
      <rect x="8.8" y="4.2" width="6.4" height="1.9" rx="0.9" fill="#D97706" />
      <ellipse cx="12" cy="11.6" rx="6.6" ry="5.6" fill="#B91C1C" />
      <ellipse cx="12" cy="11.6" rx="3.4" ry="5.5" stroke="#FDE68A" strokeOpacity="0.65" strokeWidth="0.95" />
      <path d="M12 6.1v11" stroke="#FDE68A" strokeOpacity="0.55" strokeWidth="0.85" />
      <rect x="9.1" y="17.1" width="5.8" height="1.8" rx="0.85" fill="#D97706" />
      <path d="M12 18.9v3.3M10.4 18.9l-.6 2.6M13.6 18.9l.6 2.6" stroke="#D97706" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

/** Hoa Mai 5 cánh vàng đồng — biểu tượng mùa Xuân phương Nam. */
export function TetApricotIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <g fill="#F59E0B" stroke="#B45309" strokeWidth="0.8">
        <circle cx="12" cy="6.2" r="3.4" />
        <circle cx="17.5" cy="10.2" r="3.4" />
        <circle cx="15.4" cy="16.7" r="3.4" />
        <circle cx="8.6" cy="16.7" r="3.4" />
        <circle cx="6.5" cy="10.2" r="3.4" />
      </g>
      <circle cx="12" cy="12" r="2.2" fill="#FFFDF9" />
      <circle cx="12" cy="12" r="1.15" fill="#B91C1C" />
      <g fill="#D97706">
        <circle cx="12" cy="9.4" r="0.55" />
        <circle cx="14.4" cy="11.2" r="0.55" />
        <circle cx="13.5" cy="14" r="0.55" />
        <circle cx="10.5" cy="14" r="0.55" />
        <circle cx="9.6" cy="11.2" r="0.55" />
      </g>
    </svg>
  );
}

/** Hoa Đào 5 cánh hồng phai — biểu tượng mùa Xuân phương Bắc. */
export function TetPeachIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <g fill="#FDA4AF" stroke="#E11D48" strokeOpacity="0.55" strokeWidth="0.75">
        <ellipse cx="12" cy="6.4" rx="2.7" ry="3.7" />
        <ellipse cx="17.3" cy="10.3" rx="2.7" ry="3.7" transform="rotate(72 17.3 10.3)" />
        <ellipse cx="15.3" cy="16.5" rx="2.7" ry="3.7" transform="rotate(144 15.3 16.5)" />
        <ellipse cx="8.7" cy="16.5" rx="2.7" ry="3.7" transform="rotate(216 8.7 16.5)" />
        <ellipse cx="6.7" cy="10.3" rx="2.7" ry="3.7" transform="rotate(288 6.7 10.3)" />
      </g>
      <circle cx="12" cy="12" r="2.1" fill="#FFF1F2" />
      <circle cx="12" cy="12" r="1.1" fill="#B91C1C" />
    </svg>
  );
}

/** Vân mây cát tường cách điệu theo mỹ thuật Á Đông hiện đại. */
export function TetCloudIcon({ size = 20, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 18"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <path
        d="M3.5 13.5h19.2c2.1 0 3.3-1.2 3.3-2.6 0-1.4-1.2-2.5-2.7-2.5-.5 0-1 .1-1.4.4-.5-2.6-2.8-4.5-5.6-4.5-2.4 0-4.4 1.3-5.3 3.3-.6-.4-1.3-.6-2.1-.6-2 0-3.6 1.5-3.8 3.4-.5-.2-1-.3-1.6-.3-1.4 0-2.5 1-2.5 2.1 0 1 1 1.3 2.5 1.3Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M11.5 13.5c0-1.2 1-2.1 2.2-2.1 1 0 1.8.7 1.8 1.6"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Phong bao Lì Xì tối giản với khóa tròn vàng đồng. */
export function TetEnvelopeIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <rect x="5" y="2.5" width="14" height="19" rx="2.4" fill="#B91C1C" stroke="#D97706" strokeWidth="1.2" />
      <path d="M5.4 7.5c4.2 3.1 9 3.1 13.2 0" stroke="#FDE68A" strokeWidth="1.25" strokeLinecap="round" />
      <circle cx="12" cy="10.2" r="2.2" fill="#F59E0B" stroke="#FFFDF9" strokeWidth="0.8" />
      <rect x="11.15" y="9.35" width="1.7" height="1.7" rx="0.25" fill="#991B1B" />
    </svg>
  );
}

/** Ấn triện vuông son đỏ Đinh Mùi 2027 (chữ triện cách điệu tối giản). */
export function TetSealIcon({ size = 20, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <rect x="2" y="2" width="20" height="20" rx="4" fill="#B91C1C" stroke="#D97706" strokeWidth="1.25" />
      <rect x="4.5" y="4.5" width="15" height="15" rx="2.2" stroke="#FDE68A" strokeOpacity="0.7" strokeWidth="0.9" />
      <text
        x="12"
        y="15.3"
        textAnchor="middle"
        fill="#FFFDF9"
        fontSize="8.6"
        fontWeight="700"
        fontFamily="Georgia, 'Times New Roman', serif"
        letterSpacing="0.04em"
      >
        27
      </text>
    </svg>
  );
}

/** Mặt Trời Trống Đồng Đông Sơn 12 cánh sao tối giản — biểu tượng di sản Việt Nam. */
export function TetDongSonIcon({ size = 18, ...props }: IconProps) {
  const rays = Array.from({ length: 12 }, (_, i) => i * 30);
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle cx="12" cy="12" r="10.2" stroke="#B45309" strokeWidth="1.15" />
      <circle cx="12" cy="12" r="7.5" stroke="#D97706" strokeWidth="0.8" strokeDasharray="1.8 1.5" />
      <circle cx="12" cy="12" r="2.6" fill="#B91C1C" stroke="#D97706" strokeWidth="0.8" />
      {rays.map((deg) => (
        <path
          key={deg}
          d="M12 4.9L12.75 8.8H11.25L12 4.9Z"
          fill="#D97706"
          transform={`rotate(${deg} 12 12)`}
        />
      ))}
    </svg>
  );
}

/** Logo MeetTINA phiên bản Tết Đỏ Son & Nhũ Vàng (thay thế khối xanh teal). */
export function TetBrandLogo({ size = 22, ...props }: IconProps) {
  const gradId = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 104 112" fill="none" aria-hidden="true" {...props}>
      <defs>
        <linearGradient id={gradId} x1="10" y1="10" x2="94" y2="96" gradientUnits="userSpaceOnUse">
          <stop stopColor="#DC2626" />
          <stop offset="0.55" stopColor="#B91C1C" />
          <stop offset="1" stopColor="#881313" />
        </linearGradient>
      </defs>
      <path
        d="M22 12h52c10 0 18 8 18 18v34c0 10-8 18-18 18H42L22 98V82C12 82 4 74 4 64V30c0-10 8-18 18-18Z"
        fill={`url(#${gradId})`}
        stroke="#D97706"
        strokeWidth="3.5"
      />
      <path d="M29 35h38M48 35v30" stroke="#FFFDF9" strokeWidth="9" strokeLinecap="round" />
      <circle cx="76" cy="24" r="4" fill="#FDE68A" />
    </svg>
  );
}

/** Biểu tượng nhỏ đầu Lân Tết cho badge / menu. */
export function TetLionIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path d="M12 2.5L13.6 6H10.4L12 2.5Z" fill="#F59E0B" />
      <circle cx="5.5" cy="8.5" r="2.6" fill="#FFFDF9" stroke="#D97706" strokeWidth="1" />
      <circle cx="18.5" cy="8.5" r="2.6" fill="#FFFDF9" stroke="#D97706" strokeWidth="1" />
      <rect x="5" y="6" width="14" height="12.5" rx="5.5" fill="#B91C1C" stroke="#D97706" strokeWidth="1.2" />
      <path d="M7.5 10.2c.8-.9 2-.9 2.8 0M13.7 10.2c.8-.9 2-.9 2.8 0" stroke="#FDE68A" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="9" cy="12.5" r="1.4" fill="#1F1412" />
      <circle cx="15" cy="12.5" r="1.4" fill="#1F1412" />
      <circle cx="8.6" cy="12.1" r="0.45" fill="#FFFDF9" />
      <circle cx="14.6" cy="12.1" r="0.45" fill="#FFFDF9" />
      <ellipse cx="12" cy="15" rx="2.1" ry="1.4" fill="#F59E0B" />
      <path d="M8.5 18.8h7" stroke="#FFFDF9" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}
