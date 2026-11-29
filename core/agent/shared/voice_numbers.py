"""Conservative comparison facts only; never rewrite source quotes or spoken answers."""
from fractions import Fraction
import re
import unicodedata

DIGITS = dict(zip('không một hai ba bốn năm sáu bảy tám chín'.split(), range(10)))
DIGITS.update(mốt=1, tư=4, lăm=5)
SCALES = {'nghìn':1000, 'ngàn':1000, 'triệu':10**6, 'tỷ':10**9, 'tỉ':10**9}
STRUCTURAL = {'mười','mươi','trăm','phẩy',*SCALES}
WORDS = '|'.join(sorted({*DIGITS,*STRUCTURAL,'linh','lẻ'}, key=lambda word: (-len(word),word)))
QUANTITY = re.compile(
    r'(?<!\w)(?:(?P<vprefix>v)(?=\d))?(?P<sign>[+−-]|(?:âm|dương)[^\S\r\n]+)?'
    r'(?P<amount>\d+(?:[.,:/-]\d+)*|(?:'+WORDS+r')(?:[^\S\r\n]+(?:'+WORDS+r'))*)'
    r'(?P<scale>[^\S\r\n]+(?:nghìn|ngàn|triệu|tỷ|tỉ)\b)?'
    r'(?P<unit>[^\S\r\n]*(?:phần[^\S\r\n]+trăm\b|%|đô[^\S\r\n]+la\b|usd\b|vnd\b|vnđ\b|đồng\b|đ\b|₫|eur\b|euro\b))?'
    r'(?P<basis>[^\S\r\n]*(?:/[^\S\r\n]*|(?:mỗi|một)[^\S\r\n]+)(?:lượng|chỉ)\b)?'
    r'(?!\w)')
UNITS = {'phần trăm':'percent', '%':'percent', 'đô la':'usd', 'usd':'usd',
         'vnd':'vnd', 'vnđ':'vnd', 'đồng':'vnd', 'đ':'vnd', '₫':'vnd', 'eur':'eur', 'euro':'eur'}
COUNT = re.compile(r'[^\S\r\n]+(?:đứa|người|cái|chiếc|cấp|lần)\b')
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
    total, group, previous = 0, [], 10**12
    for word in words:
        if word not in SCALES:
            group.append(word); continue
        scale = SCALES[word]
        if not group or scale>=previous: raise ValueError('Ambiguous scale')
        total += _small(group)*scale; group = []; previous = scale
    if group: total += _small(group)
    return total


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
    if UNITS.get(unit) in ('vnd','usd','eur'):
        vietnamese = unit in ('vnđ','đồng','đ','₫') or bool(scale)
        for grouping, decimal in (('.',','), (',','.')):
            pattern = r'\d{1,3}(?:'+re.escape(grouping)+r'\d{3})+(?:'+re.escape(decimal)+r'\d+)?'
            if (re.fullmatch(pattern,amount) and (vietnamese and grouping=='.'
                    or amount.count(grouping)>1 or decimal in amount)):
                return Fraction(amount.replace(grouping,'').replace(decimal,'.'))
    # shortcut: single ambiguous separators, dates and versions stay literal without currency evidence.
    if not re.fullmatch(r'\d+(?:[.,]\d+)?',amount) or re.search(r'[.,]\d{3}$',amount):
        raise ValueError('Ambiguous numeric spelling')
    return Fraction(amount.replace(',','.'))


def numeric_facts(text, *, as_source=False):
    text = unicodedata.normalize('NFKC', text).casefold()
    facts = set()
    for match in QUANTITY.finditer(text):
        amount = match['amount']; unit = ' '.join((match['unit'] or '').split())
        if not amount[0].isdigit() and amount.split()[0] not in {*DIGITS,'mười'}: continue
        if not amount[0].isdigit() and not (STRUCTURAL.intersection(amount.split()) or unit
                or COUNT.match(text[match.end():])):
            continue  # Bare “không”/“năm” may mean negation/year, not a quantity.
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
