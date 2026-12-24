"""Conservative comparison facts only; never rewrite source quotes or spoken answers."""
from fractions import Fraction
import re
import unicodedata

DIGITS = dict(zip('không một hai ba bốn năm sáu bảy tám chín'.split(), range(10)))
DIGITS.update(mốt=1, tư=4, lăm=5)
_SINGLE_CARDINALS_STRICT = frozenset({'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'})
_PLURAL_CARDINALS = frozenset({'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'})
SCALES = {'nghìn':1000, 'ngàn':1000, 'triệu':10**6, 'tỷ':10**9, 'tỉ':10**9}
STRUCTURAL = {'mười','mươi','trăm','phẩy',*SCALES}
# Avoid swallowing Vietnamese "tỷ lệ"/"tỉ lệ" ("ratio") as the billion scale word.
_WORD_TOKEN = r'(?:(?:tỷ|tỉ)(?![^\S\r\n]+lệ\b)|' + '|'.join(
    sorted({*DIGITS, *STRUCTURAL, 'linh', 'lẻ'} - {'tỷ', 'tỉ'}, key=lambda word: (-len(word), word))
) + r')'
_ATTACHED_UNIT = r'(?:m(?:2|²)?|km|cm|mm|kg|g|ha|ms|gb|mb|tb)'
QUANTITY = re.compile(
    r'(?<!\w)(?:(?P<vprefix>v)(?=\d))?(?P<sign>[+−-]|(?:âm|dương)[^\S\r\n]+)?'
    r'(?P<amount>\d+(?:[.,:/-]\d+)*(?![.,:/-]\d)|(?:'+_WORD_TOKEN+r')(?:[^\S\r\n]+(?:'+_WORD_TOKEN+r'))*)'
    r'(?P<scale>[^\S\r\n]+(?:nghìn|ngàn|triệu|(?:tỷ|tỉ)(?![^\S\r\n]+lệ\b))\b)?'
    r'(?P<unit>[^\S\r\n]*(?:phần[^\S\r\n]+trăm\b|%|đô[^\S\r\n]+la\b|usd\b|vnd\b|vnđ\b|đồng\b|đ\b|₫|eur\b|euro\b))?'
    r'(?P<basis>[^\S\r\n]*(?:/[^\S\r\n]*|(?:mỗi|một)[^\S\r\n]+)(?:lượng|chỉ)\b)?'
    r'(?!(?!'+_ATTACHED_UNIT+r'\b)\w)')
UNITS = {'phần trăm':'percent', '%':'percent', 'đô la':'usd', 'usd':'usd',
         'vnd':'vnd', 'vnđ':'vnd', 'đồng':'vnd', 'đ':'vnd', '₫':'vnd', 'eur':'eur', 'euro':'eur'}
COUNT = re.compile(r'[^\S\r\n]+(?:đứa|người|cái|chiếc|cấp|lần)\b')
_CARDINAL_COUNT = re.compile(
    r'[^\S\r\n]+(?:'
    r'vị[^\S\r\n]+trí|hạng[^\S\r\n]+mục|máy[^\S\r\n]+bay|công[^\S\r\n]+cụ|tính[^\S\r\n]+năng|phương[^\S\r\n]+án|'
    r'chuyến|giờ|tiếng|phút|giây|ngày|tuần|tháng|năm|mét|km|cm|mm|kg|lít|tấn|ha|'
    r'm(?:2|²)?|g|loại|bước|tuyến|nhóm|đội|phòng|tầng|xe|tàu|vòng|đợt|phiên|buổi|ca|quý|kỳ|'
    r'điểm|mục|cổng|cửa|làn|bên|khu|câu|dòng|lượt'
    r')\b'
)
_TIME_WORDS = '|'.join(sorted({*DIGITS, 'mười', 'mươi', 'linh', 'lẻ'}, key=lambda w: (-len(w), w)))
_TIME_PART = rf'(?:\d{{1,2}}|(?:{_TIME_WORDS})(?:[^\S\r\n]+(?:{_TIME_WORDS})){{0,2}})'
_CLOCK_TIME_RE = re.compile(
    r'(?<!\w)(?:'
    r'(?<!\d:)(?P<dh>\d{1,2}):(?P<dm>\d{2})(?!:\d)'
    r'|(?P<hh>\d{1,2})h(?:'
        r'(?P<hm>\d{2})\b'
        r'|[^\S\r\n]*(?P<hhalf>rưỡi)\b'
        r'|[^\S\r\n]+(?:(?P<hexact>đúng)|(?P<hbare_period>sáng|trưa|chiều|tối|đêm|khuya))\b'
    r')'
    r'|(?P<wh>' + _TIME_PART + r')[^\S\r\n]+giờ(?:'
        r'[^\S\r\n]+(?P<half>rưỡi)\b'
        r'|[^\S\r\n]+(?P<wm>' + _TIME_PART + r')(?P<phut>[^\S\r\n]+phút\b)?'
        r'|[^\S\r\n]+(?:(?P<exact>đúng)|(?P<bare_period>sáng|trưa|chiều|tối|đêm|khuya))\b'
    r')'
    r')(?:[^\S\r\n]+(?P<period>sáng|trưa|chiều|tối|đêm|khuya)\b)?(?!\w)'
)
_SEMVER_RE = re.compile(r'^(\d{1,3})\.(\d{1,2})\.(\d{1,2})$')
_ISO_DATE_RE = re.compile(r'^(\d{4})-(\d{1,2})-(\d{1,2})$')
_SLASH_DATE_RE = re.compile(r'^(\d{1,2})/(\d{1,2})/(\d{4})$')
_EN_MONTHS = {
    'january': 1, 'jan': 1, 'february': 2, 'feb': 2, 'march': 3, 'mar': 3,
    'april': 4, 'apr': 4, 'may': 5, 'june': 6, 'jun': 6, 'july': 7, 'jul': 7,
    'august': 8, 'aug': 8, 'september': 9, 'sept': 9, 'sep': 9,
    'october': 10, 'oct': 10, 'november': 11, 'nov': 11, 'december': 12, 'dec': 12,
}
_EN_MONTH_PATTERN = '|'.join(sorted(_EN_MONTHS, key=len, reverse=True))
_EN_MONTH_DATE_RE = re.compile(
    rf'(?<!\w)(?:(?P<m1>{_EN_MONTH_PATTERN})\.?\s+\d{{1,4}}\b|\b\d{{1,2}}\s+(?P<m2>{_EN_MONTH_PATTERN})\.?(?!\w))'
)


def _small(words):
    value = 0; separated = False
    if len(words)>=2 and words[0] in DIGITS and words[1]=='trăm':
        value = DIGITS[words[0]]*100; words = words[2:]
        if words and words[0] in ('linh','lẻ'):
            words = words[1:]; separated = True
            if not words: raise ValueError('Incomplete cardinal')
    if not words: return value
    if words[0]=='mười':
        value += 10; words = words[1:]
    elif len(words)>=2 and words[0] in DIGITS and DIGITS[words[0]]>=2 and words[1]=='mươi':
        value += DIGITS[words[0]]*10; words = words[2:]
    if words:
        if len(words)!=1 or words[0] not in DIGITS: raise ValueError('Ambiguous cardinal')
        if words[0]=='năm' and value and not separated: raise ValueError('Year or cardinal')
        value += DIGITS[words[0]]
    return value


def _integer(words):
    total, section, group = 0, 0, []
    major_prev, sub_prev = 10**12, 10**12
    for word in words:
        if word not in SCALES:
            group.append(word); continue
        scale = SCALES[word]
        if scale in (10**6, 10**9) and major_prev == 10**12 and sub_prev == 1000 and (section > 0 or group):
            if group:
                section += _small(group)
                group = []
            total += section * scale
            section = 0
            major_prev = scale
            sub_prev = scale
            continue
        if not group or scale >= sub_prev:
            raise ValueError('Ambiguous scale')
        if scale in (10**6, 10**9) and scale < major_prev and section == 0:
            total += _small(group) * scale
            group = []
            major_prev = scale
            sub_prev = scale
        else:
            section += _small(group) * scale
            group = []
            sub_prev = scale
    if group:
        section += _small(group)
    return total + section


def _words(amount):
    parts = amount.split(' phẩy ')
    if len(parts)>2: raise ValueError('Ambiguous decimal')
    value = Fraction(_integer(parts[0].split()))
    if len(parts)==2:
        digits = parts[1].split()
        scale = SCALES[digits.pop()] if digits and digits[-1] in SCALES else 1
        if not digits or any(word not in DIGITS for word in digits): raise ValueError('Ambiguous decimal')
        value += Fraction(int(''.join(str(DIGITS[word]) for word in digits)),10**len(digits))
        value *= scale
    return value


def _digits(amount, unit, scale):
    has_currency = UNITS.get(unit) in ('vnd','usd','eur')
    if has_currency or bool(scale):
        vietnamese = unit in ('vnđ','đồng','đ','₫') or bool(scale)
        for grouping, decimal in (('.',','), (',','.')):
            pattern = r'\d{1,3}(?:'+re.escape(grouping)+r'\d{3})+(?:'+re.escape(decimal)+r'\d+)?'
            if (re.fullmatch(pattern,amount) and (vietnamese and grouping=='.'
                    or (has_currency and (amount.count(grouping)>1 or decimal in amount)))):
                return Fraction(amount.replace(grouping,'').replace(decimal,'.'))
    # shortcut: single ambiguous separators, dates and versions stay literal without currency evidence.
    if not re.fullmatch(r'\d+(?:[.,]\d+)?',amount) or re.search(r'[.,]\d{3}$',amount):
        raise ValueError('Ambiguous numeric spelling')
    return Fraction(amount.replace(',','.'))


def _parse_time_component(raw: str, *, max_val: int, allow_leading_sep: bool = False) -> int | None:
    token = raw.strip()
    if not token:
        return None
    if token.isdigit():
        val = int(token)
        return val if 0 <= val <= max_val else None
    parts = token.split()
    if allow_leading_sep and len(parts) == 2 and parts[0] in ('linh', 'lẻ', 'không') and parts[1] in DIGITS:
        val = DIGITS[parts[1]]
        return val if 0 <= val <= max_val else None
    if len(parts) == 1 and parts[0] in ('mốt', 'tư', 'lăm'):
        return None
    try:
        val = _small(parts)
    except ValueError:
        return None
    return val if 0 <= val <= max_val else None


def _extract_clock_times(text: str, *, as_source: bool) -> tuple[set, list[tuple[int, int]]]:
    time_facts: set = set()
    spans: list[tuple[int, int]] = []
    for match in _CLOCK_TIME_RE.finditer(text):
        period = match.group('period') or match.group('bare_period') or match.group('hbare_period')
        bare_hour = False
        if match.group('dh') is not None:
            hour = int(match.group('dh'))
            minute = int(match.group('dm'))
        elif match.group('hh') is not None:
            hour = int(match.group('hh'))
            if match.group('hm') is not None:
                minute = int(match.group('hm'))
            elif match.group('hhalf') is not None:
                minute = 30
            else:
                minute = 0
                bare_hour = True
        else:
            hour = _parse_time_component(match.group('wh'), max_val=23)
            if hour is None:
                continue
            if match.group('half') is not None:
                minute = 30
            elif match.group('wm') is not None:
                raw_wm = match.group('wm').strip()
                has_phut = bool(match.group('phut'))
                tail = text[match.end():]
                if not has_phut:
                    # Do not swallow "2 giờ 3 người" or "hai giờ ba người" as 2:03.
                    if not raw_wm.isdigit() and len(raw_wm.split()) == 1 and raw_wm in DIGITS:
                        continue
                    if COUNT.match(tail) or _CARDINAL_COUNT.match(tail):
                        continue
                minute = _parse_time_component(raw_wm, max_val=59, allow_leading_sep=True)
                if minute is None:
                    continue
            else:
                minute = 0
                bare_hour = True
        if not (0 <= hour <= 23 and 0 <= minute <= 59):
            continue
        time_facts.add(('time', hour, minute))
        if as_source and bare_hour:
            time_facts.add(('quantity', Fraction(hour), ''))
        if as_source and period in ('chiều', 'tối') and 1 <= hour <= 11:
            time_facts.add(('time', hour + 12, minute))
        spans.append((match.start(), match.end()))
    return time_facts, spans


def numeric_facts(text, *, as_source=False):
    text = unicodedata.normalize('NFKC', text).casefold()
    facts, time_spans = _extract_clock_times(text, as_source=as_source)
    for match in QUANTITY.finditer(text):
        if any(match.start() < end and match.end() > start for start, end in time_spans):
            continue
        amount = match['amount']; unit = ' '.join((match['unit'] or '').split())
        # Attached metric suffixes (e.g. "2.400m", "45m", "4.500m2") only apply to bare numeric tokens.
        if match.end() < len(text) and text[match.end()].isalnum():
            if not amount[0].isdigit() or match['scale'] or unit or match['basis']:
                continue
        if not amount[0].isdigit():
            words = amount.split()
            if words[0] not in {*DIGITS, 'mười'}:
                continue
            if not (STRUCTURAL.intersection(words) or unit):
                if len(words) == 2 and words[1] == 'năm' and (
                    words[0] in _PLURAL_CARDINALS or (as_source and words[0] == 'một')
                ):
                    amount = words[0]
                elif len(words) == 1:
                    tail = text[match.end():]
                    word = words[0]
                    if word in _SINGLE_CARDINALS_STRICT and COUNT.match(tail):
                        pass
                    elif (word in _PLURAL_CARDINALS or (as_source and word == 'một')) and _CARDINAL_COUNT.match(tail):
                        pass
                    else:
                        continue  # Bare “không”/“năm”/“một” may mean negation/year/article, not a quantity.
                else:
                    continue
        try:
            if amount[0].isdigit():
                value = _digits(amount,unit,match['scale'])
            else: value = _words(amount)
            if match['scale']: value *= SCALES[match['scale'].strip()]
            if (match['sign'] or '').strip() in ('-','−','âm'): value = -value
            canonical_unit = UNITS.get(unit,'')
            if match['basis']:
                canonical_unit += '/' + re.search(r'(lượng|chỉ)\b',match['basis'])[0]
            facts.add(('quantity',value,canonical_unit))
            if as_source and not canonical_unit and value.denominator == 1 and abs(value) >= 1000:
                grouped_comma = f'{abs(int(value)):,}'
                grouped_dot = grouped_comma.replace(',', '.')
                if value > 0:
                    facts.add(('literal', grouped_dot))
                    facts.add(('literal', grouped_comma))
                else:
                    facts.update((
                        ('literal', '-' + grouped_dot),
                        ('literal', '−' + grouped_dot),
                        ('literal', '-' + grouped_comma),
                        ('literal', '−' + grouped_comma),
                    ))
            if as_source and match['vprefix'] and not canonical_unit and not match['scale'] and '.' in amount:
                major = amount.split('.', 1)[0]
                if major.isdigit():
                    facts.add(('quantity', Fraction(int(major)), ''))
        except ValueError:
            literal = amount if match['vprefix'] else match[0].strip()
            facts.add(('literal', literal))
            if as_source and not unit and not match['scale'] and not match['sign']:
                semver = _SEMVER_RE.fullmatch(amount)
                if semver:
                    major, minor, _ = semver.groups()
                    facts.add(('quantity', Fraction(f'{major}.{minor}'), ''))
                    facts.add(('quantity', Fraction(int(major)), ''))
                iso = _ISO_DATE_RE.fullmatch(amount)
                if iso:
                    y, m, d = (int(g) for g in iso.groups())
                    if 1 <= m <= 12 and 1 <= d <= 31:
                        facts.update((('quantity', Fraction(y), ''),
                                      ('quantity', Fraction(m), ''),
                                      ('quantity', Fraction(d), '')))
                slash = _SLASH_DATE_RE.fullmatch(amount)
                if slash:
                    a, b, y = (int(g) for g in slash.groups())
                    if 1 <= a <= 31 and 1 <= b <= 31:
                        facts.update((('quantity', Fraction(a), ''),
                                      ('quantity', Fraction(b), ''),
                                      ('quantity', Fraction(y), '')))
    if as_source:
        for m in _EN_MONTH_DATE_RE.finditer(text):
            month_name = (m.group('m1') or m.group('m2') or '').rstrip('.')
            if month_name in _EN_MONTHS:
                facts.add(('quantity', Fraction(_EN_MONTHS[month_name]), ''))
    return facts
