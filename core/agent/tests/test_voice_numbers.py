"""Comparison-only Vietnamese quantities preserve evidence and the semantic review boundary."""
from copy import deepcopy
import json

import pytest

from shared.voice_knowledge import verify_voice_reply


def reply(text):
    return json.dumps({'claims':[{'text':text,'source_ids':['s0']}]},ensure_ascii=False)


@pytest.mark.parametrize('quote,claim', [
    ('Nhanh hơn mười chín phần trăm.', 'Nhanh hơn 19%.'),
    ('Tiết kiệm hai mươi tư phần trăm hạn mức.', 'Tiết kiệm 24 phần trăm hạn mức.'),
    ('Tăng 19%.', 'Tăng mười chín phần trăm.'),
    ('Tăng mười chín phẩy năm phần trăm.', 'Tăng 19,5%.'),
    ('SLA là 99,9 phần trăm.', 'SLA là 99.9%.'),
    ('Tỷ lệ một phẩy không năm phần trăm.', 'Tỷ lệ 1.05%.'),
    ('Ngân sách một trăm triệu đồng.', 'Ngân sách 100 triệu VND.'),
    ('Ngân sách 100 triệu đồng.', 'Ngân sách một trăm triệu đồng.'),
    ('Chi phí một tỷ hai trăm triệu đồng.', 'Chi phí 1200 triệu đồng.'),
    ('Khoản tiền hai trăm tỷ đô la.', 'Khoản tiền 200 tỷ USD.'),
    ('Mức âm mười chín phần trăm.', 'Mức -19%.'),
    ('Mức âm mười chín phần trăm.', 'Mức −19%.'),
    ('Mức dương hai mươi tư phần trăm.', 'Mức +24%.'),
    ('Số lượng hai đứa con.', 'Số lượng 2 đứa con.'),
    ('PostgreSQL 17.', 'PostgreSQL 17.'),
    ('Hạn 12/04/2026.', 'Hạn 12/04/2026.'),
    ('Hạn 2026-04-12 lúc 09:30.', 'Hạn 2026-04-12 lúc 09:30.'),
    ('Mức 1.000 triệu đồng.', 'Mức 1.000 triệu đồng.'),
    ('Tăng mười chín phần trăm.', 'Tăng 19.0 %.'),
    ('Mức không phần trăm.', 'Mức 0%.'),
    ('Chi phí một trăm linh năm triệu đồng.', 'Chi phí 105 triệu đồng.'),
    ('Chi phí một phẩy năm triệu đồng.', 'Chi phí 1,5 triệu VND.'),
    ('Chi phí 100 triệu đồng.', 'Chi phí 0,1 tỷ VND.'),
    ('Mức 1.000 triệu đồng.', 'Mức 1000 triệu đồng.'),
    ('Giá 150.000.000 đồng/lượng.', 'Giá 150 triệu VND mỗi lượng.'),
    ('Giá 15.000.000đ/chỉ.', 'Giá 15 triệu đồng một chỉ.'),
    ('Giá 150,5 triệu đồng/lượng.', 'Giá 150.500.000₫/lượng.'),
    ('Giá 150,000,000 VND/lượng.', 'Giá 150 triệu đồng/lượng.'),
    ('Chi phí 1.234,50 EUR.', 'Chi phí 1234,5 euro.'),
    ('Chi phí 1,234.50 USD.', 'Chi phí 1234.5 đô la.'),
    ('Giá 150.000.000,50 đồng/lượng.', 'Giá 150000000,5 đồng/lượng.'),
    ('Chi phí 150.000 đồng.', 'Chi phí 150 nghìn đồng.'),
    ('Chi phí -150.000.000 đồng.', 'Chi phí âm 150 triệu đồng.'),
])
def test_equivalent_numbers_reach_review_without_rewriting_sources_or_reply(quote,claim):
    sources=[{'id':'s0','key':'source-a','fingerprint':'a'*64,'quote':quote}]
    original=deepcopy(sources);raw=reply(claim);calls=[]
    def review(prompt):
        calls.append(json.loads(prompt))
        return '{"approved":true}'
    assert verify_voice_reply(raw,'Theo nguồn là bao nhiêu?',sources,review)==raw
    assert len(calls)==1 and calls[0]['sources']==original
    assert calls[0]['reply']['claims'][0]['text']==claim and sources==original


@pytest.mark.parametrize('quote,claim', [
    ('Mức mười chín phần trăm.', 'Mức 24%.'),
    ('Mức 19%.', 'Mức hai mươi tư phần trăm.'),
    ('Ngân sách 100 triệu đồng.', 'Ngân sách 100 tỷ đồng.'),
    ('Ngân sách một trăm triệu đồng.', 'Ngân sách một trăm tỷ đồng.'),
    ('Ngân sách 100 tỷ đồng.', 'Ngân sách 100 triệu đồng.'),
    ('Khoản tiền 100 USD.', 'Khoản tiền 100 VND.'),
    ('Mức -19%.', 'Mức 19%.'),
    ('Mức −19%.', 'Mức 19%.'),
    ('Mức 19%.', 'Mức âm mười chín phần trăm.'),
    ('Mức 19%.', 'Mức 19 triệu đồng.'),
    ('Mức mười chín phẩy năm phần trăm.', 'Mức 19.6%.'),
    ('Số một phẩy không năm.', 'Số 1.5.'),
    ('Hạn 12/04/2026.', 'Hạn 13/04/2026.'),
    ('Hạn 2026-04-12 lúc 09:30.', 'Hạn 2026-04-13 lúc 09:30.'),
    ('Mức 1.000.', 'Mức 1000.'),
    ('Chi phí 1,000 USD.', 'Chi phí 1000 USD.'),
    ('Chi phí 1.000 USD.', 'Chi phí 1000 USD.'),
    ('Chi phí 1.000 VND.', 'Chi phí 1000 VND.'),
    ('Chi phí -150.000.000 đồng.', 'Chi phí 150 triệu đồng.'),
    ('Giá 150.000.000 đồng/lượng.', 'Giá 150 tỷ đồng/lượng.'),
    ('Giá 150 triệu đồng/lượng.', 'Giá 150 triệu đồng/chỉ.'),
    ('Giá 150 triệu đồng/chỉ.', 'Giá 150 triệu đồng.'),
    ('Giá 150 triệu đồng/lượng.', 'Giá 150 triệu USD/lượng.'),
    ('Bản 1.000.000.', 'Bản 1000000.'),
    ('Hạn 18.11.2026.', 'Hạn 18112026.'),
    ('Giá 150 triệu đồng/lượng.', 'Giá 150,5 triệu đồng/lượng.'),
    ('Chưa chốt trong năm nay.', 'Đã chốt 5.'),
    ('Không thay đổi ngân sách.', 'Ngân sách 0.'),
    ('Lưu trữ mười năm.', 'Lưu trữ 15 năm.'),
    ('Lưu trữ hai mươi năm.', 'Lưu trữ 25 năm.'),
    ('Lưu trữ một trăm năm.', 'Lưu trữ 105 năm.'),
    ('Số bị ngắt: một trăm linh.', 'Số 100.'),
    ('Danh sách: mười\nchín.', 'Số 19.'),
])
def test_different_or_ambiguous_quantities_are_blocked_before_model_review(quote,claim):
    def review(_):pytest.fail('Mismatched quantities must not reach semantic approval')
    result=json.loads(verify_voice_reply(reply(claim),'Bao nhiêu?', [{'id':'s0','quote':quote}],review,diagnostics=True))
    assert result['claims']==[] and result['verification']==['numeric_mismatch']


@pytest.mark.parametrize('quote,claim', [
    ('Chưa duyệt một trăm triệu đồng.', 'Đã duyệt 100 triệu đồng.'),
    ('Lan đề xuất 100 triệu; Minh nói 120 triệu; chưa thống nhất.', 'Đã chốt 100 triệu.'),
    ('Lan phụ trách demo, ngân sách mười chín triệu đồng.', 'Minh phụ trách demo, ngân sách 19 triệu đồng.'),
])
def test_number_equivalence_never_bypasses_negation_conflict_or_name_review(quote,claim):
    sources=[{'id':'s0','quote':quote}];calls=[]
    def review(prompt):
        calls.append(json.loads(prompt))
        return '{"approved":false,"reason":"contradiction"}'
    result=json.loads(verify_voice_reply(reply(claim),'Theo nguồn?',sources,review,diagnostics=True))
    assert result['claims']==[] and result['verification']==['contradiction']
    assert len(calls)==1 and calls[0]['sources']==sources


def test_unit_mismatch_keeps_the_existing_single_repair_and_review_budget():
    sources=[{'id':'s0','quote':'Ngân sách một trăm triệu đồng.'}];repairs=[]
    def repair(prompt):repairs.append(json.loads(prompt));return reply('Ngân sách 100 triệu đồng.')
    result=json.loads(verify_voice_reply(reply('Ngân sách 100 tỷ đồng.'),'Bao nhiêu?',sources,
        lambda _:'{"approved":true}',repair=repair,diagnostics=True))
    assert result['verification']==['numeric_mismatch','approved']
    assert result['claims'][0]['text']=='Ngân sách 100 triệu đồng.'
    assert len(repairs)==1 and repairs[0]['sources']==sources


def test_citation_boundaries_cannot_join_two_cardinals_into_a_different_number():
    raw=json.dumps({'claims':[{'text':'Số 19.','source_ids':['s0','s1']}]})
    sources=[{'id':'s0','quote':'mười'},{'id':'s1','quote':'chín'}]
    result=json.loads(verify_voice_reply(raw,'Bao nhiêu?',sources,
        lambda _:pytest.fail('Two separate quotes cannot form nineteen'),diagnostics=True))
    assert result['verification']==['numeric_mismatch'] and not result['claims']


def test_non_quantity_scale_words_do_not_add_a_spurious_numeric_constraint():
    raw=reply('Tỷ lệ là 19%.')
    sources=[{'id':'s0','quote':'Tỉ lệ là mười chín phần trăm.'}]
    assert verify_voice_reply(raw,'Bao nhiêu?',sources,lambda _:'{"approved":true}')==raw


@pytest.mark.parametrize('quote,claim', [
    ('React v19.2.0 introduces Activity.', 'React 19.2.0 bổ sung Activity.'),
    ('React v19.2.0 introduces Activity.', 'React 19.2 bổ sung Activity.'),
    ('React v19.2.0 introduces Activity.', 'React 19 bổ sung Activity.'),
    ('React 19.1.0 (March 28, 2025).', 'React 19.1 phát hành tháng 3 năm 2025.'),
    ('Released on 2025-10-01 (October 1, 2025).', 'Phát hành ngày 1 tháng 10 năm 2025.'),
    ('Hạn 12/04/2026.', 'Hạn ngày 12 tháng 4 năm 2026.'),
    ('React v19.2 released.', 'React 19 ra mắt.'),
])
def test_semver_v_prefix_and_date_translations_reach_review(quote, claim):
    calls = []
    def review(prompt):
        calls.append(json.loads(prompt))
        return '{"approved":true}'
    raw = reply(claim)
    assert verify_voice_reply(raw, 'Có gì mới?', [{'id': 's0', 'quote': quote}], review) == raw
    assert len(calls) == 1


@pytest.mark.parametrize('quote,claim', [
    ('React v19.2.0 introduces Activity.', 'React 19.3 bổ sung Activity.'),
    ('React 19.1.0 (March 28, 2025).', 'React 19.1 phát hành tháng 4 năm 2025.'),
    ('Released on 2025-10-01.', 'Phát hành ngày 2 tháng 10 năm 2025.'),
    ('The schedule may change soon.', 'Lịch có thể đổi trong tháng 5.'),
    ('Mức 19.2%.', 'Mức 19%.'),
])
def test_mismatched_semver_months_or_modal_may_stay_blocked(quote, claim):
    def review(_): pytest.fail('Mismatched version/date must stay blocked')
    result = json.loads(verify_voice_reply(reply(claim), 'Có gì mới?', [{'id': 's0', 'quote': quote}], review, diagnostics=True))
    assert result['claims'] == [] and result['verification'] == ['numeric_mismatch']


@pytest.mark.parametrize('quote,claim', [
    # Vietnamese thousands dot/comma grouping matched from unambiguous spoken ASR integers (with/without space before unit).
    ('Chiều dài hai nghìn bốn trăm m rộng bốn mươi lăm m.', 'Đường băng dài 2.400 m, rộng 45 m.'),
    ('Chiều dài hai nghìn bốn trăm m rộng bốn mươi lăm m.', 'Đường băng dài 2.400m, rộng 45m.'),
    ('Chiều dài hai nghìn bốn trăm m.', 'Đường băng dài 2,400 m.'),
    ('Mở rộng lên gần bốn nghìn năm trăm m hai.', 'Nhà ga mở rộng gần 4.500 m2.'),
    ('Mở rộng lên gần bốn nghìn năm trăm m hai.', 'Nhà ga mở rộng gần 4.500m2.'),
    ('Mở rộng lên gần bốn nghìn năm trăm m hai.', 'Nhà ga mở rộng gần 4.500m².'),
    ('Từ hai trăm nghìn lên năm trăm nghìn lượt hành khách.', 'Công suất từ 200.000 lên 500.000 lượt khách.'),
    # Compound spoken scales ("hai nghìn bốn trăm tỷ đồng", "một nghìn tỷ", "một nghìn hai trăm triệu").
    ('Tổng mức đầu tư gần hai nghìn bốn trăm tỷ đồng trong mười sáu tháng.', 'Tổng vốn đầu tư gần 2.400 tỷ đồng trong 16 tháng.'),
    ('Quy mô hai nghìn bốn trăm tỷ.', 'Quy mô 2.400 tỷ.'),
    ('Tổng dư nợ một nghìn tỷ đồng.', 'Tổng dư nợ 1.000 tỷ VND.'),
    ('Ngân sách một nghìn hai trăm triệu đồng.', 'Ngân sách 1.200 triệu VND.'),
    ('Doanh thu hai nghìn bốn trăm tỷ năm trăm triệu đồng.', 'Doanh thu 2400500 triệu đồng.'),
    ('Mức một nghìn tỷ lệ tăng mười chín phần trăm.', 'Mức 1.000 với tỷ lệ tăng 19%.'),
    # Spoken and written Vietnamese clock times.
    ('Đúng tám giờ ba mươi phút sáng nay chuyến bay hạ cánh.', 'Đúng 8:30 sáng nay chuyến bay hạ cánh.'),
    ('Đúng tám giờ ba mươi phút sáng nay.', 'Đúng 08:30 sáng nay.'),
    ('Đúng tám giờ ba mươi phút sáng nay.', 'Đúng 8h30 sáng nay.'),
    ('Đúng tám giờ rưỡi sáng nay.', 'Đúng 8:30 sáng nay.'),
    ('Đúng tám giờ rưỡi sáng nay.', 'Đúng 8h rưỡi sáng nay.'),
    ('Lúc tám giờ sáng nay bắt đầu.', 'Lúc 8h sáng bắt đầu.'),
    ('Lúc tám giờ tối bắt đầu.', 'Lúc 20:00 bắt đầu.'),
    ('Lúc tám giờ linh năm phút bắt đầu.', 'Lúc 08:05 bắt đầu.'),
    ('Lúc tám giờ sáng nay bắt đầu.', 'Lúc 8:00 bắt đầu.'),
    ('Lúc tám giờ sáng nay bắt đầu.', 'Lúc 8 giờ bắt đầu.'),
    ('Cuộc họp hai giờ ba mươi chiều.', 'Cuộc họp lúc 14:30.'),
    ('Hạn 2026-04-12 lúc 09:30.', 'Hạn 2026-04-12 lúc chín giờ ba mươi phút.'),
    # Single-word spoken counts (and "một" as source allowed for "1", while "một" as article in claim stays non-blocking).
    ('Sân đỗ có ba vị trí.', 'Sân đỗ có 3 vị trí.'),
    ('Khai thác với ba chuyến khứ hồi mỗi tuần.', 'Khai thác 3 chuyến khứ hồi mỗi tuần.'),
    ('Luôn mang theo hai loại này.', 'Luôn mang theo 2 loại này.'),
    ('Sân đỗ có một vị trí dự phòng.', 'Sân đỗ có 1 vị trí dự phòng.'),
    ('Dự án triển khai trong ba năm.', 'Dự án triển khai trong 3 năm.'),
    ('Bảo hành năm năm.', 'Bảo hành 5 năm.'),
    ('Hợp đồng một năm.', 'Hợp đồng 1 năm.'),
    ('Điểm đáng chú ý là đường băng mới.', 'Một điểm đáng chú ý là đường băng mới.'),
    ('Trong hai giờ ba người đã làm xong.', 'Trong 2 giờ có 3 người làm xong.'),
    ('Trong 2 giờ 3 người đã làm xong.', 'Trong hai giờ ba người làm xong.'),
])
def test_vietnamese_asr_thousands_compound_scales_times_and_counts_reach_review(quote, claim):
    calls = []
    def review(prompt):
        calls.append(json.loads(prompt))
        return '{"approved":true}'
    raw = reply(claim)
    assert verify_voice_reply(raw, 'Tóm tắt giúp tôi.', [{'id': 's0', 'quote': quote}], review) == raw
    assert len(calls) == 1


@pytest.mark.parametrize('quote,claim', [
    ('Chiều dài hai nghìn bốn trăm m.', 'Đường băng dài 2.500 m.'),
    ('Chiều dài hai nghìn bốn trăm m.', 'Đường băng dài 2.500m.'),
    ('Chiều rộng bốn mươi lăm m.', 'Chiều rộng 50m.'),
    ('Dự án triển khai trong ba năm.', 'Dự án triển khai trong 4 năm.'),
    ('Kênh bam có sản phẩm mới.', 'Kênh có 3 sản phẩm mới.'),
    ('Mã sản phẩm 2.400x mới ra.', 'Mã sản phẩm 2 mới ra.'),
    ('Tổng mức đầu tư gần hai nghìn bốn trăm tỷ đồng.', 'Tổng vốn gần 2.400 triệu đồng.'),
    ('Tổng mức đầu tư hai tỷ một nghìn năm trăm triệu đồng.', 'Tổng vốn 3.500 triệu đồng.'),
    ('Đúng tám giờ ba mươi phút sáng nay.', 'Đúng 8:45 sáng nay.'),
    ('Đúng tám giờ ba mươi phút sáng nay.', 'Đúng 9:30 sáng nay.'),
    ('Cuộc họp hai giờ ba mươi sáng.', 'Cuộc họp lúc 14:30.'),
    ('Họp hai giờ đồng hồ.', 'Họp lúc 2:00.'),
    ('Sân đỗ có ba vị trí.', 'Sân đỗ có 4 vị trí.'),
    ('Không có vị trí nào.', 'Có 0 vị trí.'),
    ('Trong hai giờ ba người đã làm xong.', 'Họp lúc 2:03.'),
    ('Ngân sách một tỷ hai nghìn tỷ đồng.', 'Ngân sách 2001 tỷ đồng.'),
])
def test_mismatched_vietnamese_scales_times_and_counts_stay_blocked(quote, claim):
    def review(_): pytest.fail('Mismatched Vietnamese quantity/time must not reach review')
    result = json.loads(verify_voice_reply(reply(claim), 'Bao nhiêu?', [{'id': 's0', 'quote': quote}], review, diagnostics=True))
    assert result['claims'] == [] and result['verification'] == ['numeric_mismatch']


