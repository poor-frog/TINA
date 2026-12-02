import json
from datetime import datetime,timezone
from uuid import uuid4

import pytest
from fastapi import FastAPI,HTTPException
from fastapi.testclient import TestClient

from control_plane import meeting_knowledge as api
from control_plane.voice_actions import create_draft,review_draft,VoiceActionReview
from control_plane.workspace_reader import WorkspaceReader
from shared.voice_knowledge import context_handle

HEADERS={'X-User-Id':'7','X-Internal-Secret':'test-internal'}
URL='/api/internal/meeting-voice/1'


@pytest.fixture
def tools(tmp_path,monkeypatch):
    root=tmp_path/'7';root.mkdir()
    row={'id':1,'user_id':7,'status':'active','platform':'google_meet','data':{'voice_assistant':{
        'enabled':True,'include_transcript':False,'include_approved_actions':False,'documents':[],
        'revision':1,'engine':'livekit'}}}
    state={'prompts':[],'mutate':None}
    def get(base,subject,mid,path):
        if str(subject)!='7' or mid!=1:raise HTTPException(404)
        if path.endswith('/canonical'):return {'segments':[]}
        return json.loads(json.dumps(row))
    def complete(request,raw):
        body=json.loads(raw);state['prompts'].append(body)
        if state['mutate']:state['mutate']()
        if body['mode']=='voice_plan':return '{"tool_calls":[]}'
        source=next((s for s in body['sources'] if s['kind']=='calculation'),body['sources'][0])
        return json.dumps({'claims':[{'text':source['quote'],'source_ids':[source['id']]}]})
    monkeypatch.setenv('TINA_INTERNAL_API_SECRET','test-internal');monkeypatch.setattr(api,'meeting_get',get)
    app=FastAPI();api.register(app,lambda r:r.headers.get('x-user-id'),lambda r,s:root,
        WorkspaceReader(str(tmp_path)),'http://meeting.test',complete)
    directory=root/'.meeting-knowledge'/'1'/'voice-drafts';directory.mkdir(parents=True)
    def approved(kind='task',mid=1,owner='7'):
        draft=create_draft(directory,request_id=str(uuid4()),meeting_id=mid,owner=owner,policy_revision=1,
            kind=kind,title='Demo',details='Chi phí: 100 và 200. Hạn đã duyệt: 2026-11-20.')
        review=VoiceActionReview(expected_revision=1,status='approved',title='Demo',details=draft.details,
            assignee_label='An',due='2026-11-20')
        def safe(relative):path=root/relative;path.mkdir(parents=True,exist_ok=True);return path
        return review_draft(root,directory,draft,review,safe,lambda:None)
    return TestClient(app),root,row,state,approved


def test_approved_actions_are_opt_in_same_owner_meeting_and_live_entity_fingerprinted(tools):
    client,root,row,state,approved=tools
    saved=approved();approved('decision',mid=2);approved(owner='8')
    question={'question':'Task demo đã giao ai và hạn khi nào?','revision':1}
    body=question|{'operation':'lookup','lookup':{'name':'search_approved_actions','query':'demo'}}
    assert client.post(URL+'/agent',headers=HEADERS,json=body).status_code==403
    row['data']['voice_assistant']['include_approved_actions']=True
    lookup=client.post(URL+'/agent',headers=HEADERS,json=body)
    assert lookup.status_code==200
    sources=lookup.json()['sources'];assert sources and {s['path'] for s in sources}=={saved['path']}
    assert any('An' in s['quote'] for s in sources)
    original=sources[0]
    sources_body={'sources':[{'key':original['key'],'fingerprint':original['fingerprint']}]}
    assert client.post(URL+'/sources',headers=HEADERS,json=sources_body).json()['unavailable']==0
    (root/saved['path']).write_text((root/saved['path']).read_text().replace('state: open','state: done').replace('status: open','status: done'))
    assert client.post(URL+'/sources',headers=HEADERS,json=sources_body).json()['unavailable']==1
    row['data']['voice_assistant']['include_approved_actions']=False
    assert client.post(URL+'/sources',headers=HEADERS,json=sources_body).json()['sources']==[]


def test_calculate_tool_uses_spoken_inputs_and_recomputes_sources_for_inspection(tools):
    client,_,row,state,_=tools
    query=json.dumps({'expression':'100+200'})
    body={'question':'Tính 100 cộng 200','revision':1}
    call={'name':'calculate','query':query}
    result=client.post(URL+'/agent',headers=HEADERS,json=body|{'operation':'lookup','lookup':call})
    assert result.status_code==200 and result.json()['source_count']==1
    source=result.json()['sources'][0];assert '300.' in source['quote']
    answer=client.post(URL+'/answer',headers=HEADERS,json=body|{'lookups':[call]})
    assert answer.status_code==200 and '300.' in answer.json()['text']
    evidence=client.post(URL+'/sources',headers=HEADERS,json={'sources':[{'key':source['key'],'fingerprint':source['fingerprint']}]})
    assert evidence.status_code==200 and evidence.json()['sources'][0]['kind']=='calculation'
    invalid=client.post(URL+'/agent',headers=HEADERS,json=body|{'operation':'lookup','lookup':{'name':'calculate','query':'{"expression":"100+999"}'}})
    assert invalid.json()['source_count']==0 and invalid.json()['error']=='invalid_or_unsupported_inputs'
    missing=client.post(URL+'/answer',headers=HEADERS,json=body|{'lookups':[{'name':'calculate','query':'invalid json'}]})
    assert missing.status_code==200 and missing.json()['clarification'] is True


def test_document_calculation_needs_a_returned_handle_and_revocation_blocks_the_final_answer(tools):
    client,root,row,state,approved=tools
    saved=approved();row['data']['voice_assistant']['include_approved_actions']=True
    body={'question':'Tính tổng chi phí demo đã duyệt','revision':1}
    lookup=client.post(URL+'/agent',headers=HEADERS,json=body|{'operation':'lookup',
        'lookup':{'name':'search_approved_actions','query':'chi phí'}}).json()
    source=next(s for s in lookup['sources'] if '100 và 200' in s['quote']);handle=source['context_handle']
    call={'name':'calculate','query':json.dumps({'expression':'100+200','context_handles':[handle]},separators=(',',':'))}
    assert client.post(URL+'/agent',headers=HEADERS,json=body|{'operation':'lookup','lookup':call}).json()['source_count']==0
    calculation=client.post(URL+'/agent',headers=HEADERS,json=body|{'operation':'lookup','lookup':call,'context_handles':[handle]})
    assert calculation.json()['source_count']==1
    calls=[{'name':'search_approved_actions','query':'chi phí'},call]
    result=client.post(URL+'/answer',headers=HEADERS,json=body|{'lookups':calls})
    assert result.status_code==200 and any(s.get('path')==saved['path'] for s in result.json()['sources'])
    state['mutate']=lambda:(root/saved['path']).write_text((root/saved['path']).read_text().replace('100 và 200','100 và 900'))
    assert client.post(URL+'/answer',headers=HEADERS,json=body|{'lookups':calls}).status_code==409


def test_public_routes_do_not_offer_private_action_or_calculation_tools(tools):
    client,_,row,_,approved=tools
    approved();row['data']['voice_assistant']['include_approved_actions']=True
    for question in ['Tìm web về demo','Kiến thức chung: CPU là gì?']:
        value=client.post(URL+'/agent',headers=HEADERS,json={'question':question,'revision':1,'operation':'context'})
        assert value.status_code==200 and 'search_approved_actions' not in value.json()['available_tools']
        assert 'calculate' not in value.json()['available_tools']


def test_get_live_agenda_reads_live_state_sections_enforces_transcript_policy_and_revalidates(tmp_path, monkeypatch):
    from shared.voice_knowledge import voice_route
    root = tmp_path / '7'; root.mkdir()
    row = {'id': 1, 'user_id': 7, 'status': 'active', 'platform': 'google_meet', 'data': {'voice_assistant': {
        'enabled': True, 'include_transcript': False, 'include_approved_actions': False, 'documents': [],
        'revision': 1, 'engine': 'livekit'}}}
    live_state = {
        'version': 'meeting-state.v1', 'configured': True, 'enabled': True, 'revision': 3,
        'active_topic': 'ag-2',
        'goal': {'text': 'Chốt kế hoạch release Q3', 'revision': 1, 'tentative': False, 'evidence': []},
        'items': [
            {'id': 'ag-1', 'type': 'agenda', 'text': 'Review ngân sách hạ tầng', 'status': 'completed',
             'revision': 2, 'details': {}, 'evidence': [{'segment_id': 'seg-1', 'speaker_name': 'Lan', 'start_ms': 12000, 'quote': 'Review ngân sách'}]},
            {'id': 'ag-2', 'type': 'agenda', 'text': 'Chốt lịch release Q3', 'status': 'in_progress',
             'revision': 1, 'details': {}, 'evidence': []},
            {'id': 'ag-3', 'type': 'agenda', 'text': 'Phân công QA automation', 'status': 'pending',
             'revision': 1, 'details': {}, 'evidence': []},
            {'id': 'co-1', 'type': 'conclusion', 'text': 'Chốt dùng Bedrock Nova cho bản staging', 'status': 'agreed',
             'revision': 1, 'details': {}, 'evidence': [{'segment_id': 'seg-2', 'speaker_name': 'Minh', 'start_ms': 45000, 'quote': 'Chốt dùng Bedrock Nova'}]},
            {'id': 'co-2', 'type': 'conclusion', 'text': 'Đề xuất dời lịch sang thứ Sáu', 'status': 'proposed',
             'revision': 1, 'provisional': True, 'details': {}, 'evidence': []},
            {'id': 'qu-1', 'type': 'question', 'text': 'Ai sẽ trực on-call cuối tuần?', 'status': 'open',
             'revision': 1, 'details': {}, 'evidence': []},
            {'id': 'ta-1', 'type': 'task', 'text': 'Cập nhật runbook deploy', 'status': 'in_progress',
             'revision': 1, 'details': {'assignees': ['Lan'], 'deadline_text': 'Thứ Sáu'}, 'evidence': []},
            {'id': 'ag-hidden', 'type': 'agenda', 'text': 'Secret item', 'status': 'pending', 'hidden': True, 'revision': 1, 'details': {}, 'evidence': []},
            {'id': 'co-stale', 'type': 'conclusion', 'text': 'Stale decision', 'status': 'agreed', 'stale': True, 'revision': 1, 'details': {}, 'evidence': []},
            {'id': 'ta-cancel', 'type': 'task', 'text': 'Dropped task', 'status': 'cancelled', 'revision': 1, 'details': {}, 'evidence': []},
        ],
    }
    state = {'prompts': [], 'mutate': None}
    def get(base, subject, mid, path):
        if str(subject) != '7' or mid != 1: raise HTTPException(404)
        if path.endswith('/canonical'):
            return {'segments': [{'segment_id': 'seg-1', 'speaker_name': 'Lan', 'start_ms': 12000, 'end_ms': 15000, 'text': 'Chúng ta đã review ngân sách xong.'}]}
        if path.endswith('/state'):
            return json.loads(json.dumps(live_state))
        return json.loads(json.dumps(row))
    def complete(request, raw):
        body = json.loads(raw); state['prompts'].append(body)
        if state['mutate']: state['mutate']()
        if body['mode'] == 'voice_plan':
            return json.dumps({'tool_calls': [{'name': 'get_live_agenda', 'arguments': {'section': 'agenda'}}]})
        source = next(s for s in body['sources'] if s['kind'] == 'meeting_state' and 'Phân công QA automation' in s['quote'])
        return json.dumps({'claims': [{'text': 'Còn mục Phân công QA automation đang chờ bàn.', 'source_ids': [source['id']]}]})
    monkeypatch.setenv('TINA_INTERNAL_API_SECRET', 'test-internal')
    monkeypatch.setattr(api, 'meeting_get', get)
    app = FastAPI()
    api.register(app, lambda r: r.headers.get('x-user-id'), lambda r, s: root,
        WorkspaceReader(str(tmp_path)), 'http://meeting.test', complete)
    client = TestClient(app)

    # Routing keeps English and Vietnamese agenda/open-question queries on meeting path.
    assert voice_route('What is left on the agenda?')[0] == 'meeting'
    assert voice_route('What are the open questions?')[0] == 'meeting'
    assert voice_route('Còn mục nào trong agenda chưa bàn không?')[0] == 'meeting'

    # Denied when include_transcript is False.
    q = {'question': 'Còn mục nào trong agenda chưa bàn không?', 'revision': 1}
    ctx_off = client.post(URL + '/agent', headers=HEADERS, json=q | {'operation': 'context'})
    assert ctx_off.status_code == 200 and 'get_live_agenda' not in ctx_off.json()['available_tools']
    assert client.post(URL + '/agent', headers=HEADERS, json=q | {'operation': 'lookup', 'lookup': {'name': 'get_live_agenda', 'query': 'agenda'}}).status_code == 403
    assert client.post(URL + '/answer', headers=HEADERS, json=q | {'lookups': [{'name': 'get_live_agenda', 'query': 'agenda'}]}).status_code == 403

    # Enabled when include_transcript is True and live state is configured with active items.
    row['data']['voice_assistant']['include_transcript'] = True
    ctx_on = client.post(URL + '/agent', headers=HEADERS, json=q | {'operation': 'context'})
    assert ctx_on.status_code == 200 and 'get_live_agenda' in ctx_on.json()['available_tools']

    # Plan does not fast-skip when user asks about agenda progress.
    plan = client.post(URL + '/agent', headers=HEADERS, json=q | {'operation': 'plan'})
    assert plan.status_code == 200 and plan.json()['tool_calls'] == [{'name': 'get_live_agenda', 'query': 'agenda'}]

    # Lookup filters sections accurately and omits hidden/stale/cancelled items.
    ag = client.post(URL + '/agent', headers=HEADERS, json=q | {'operation': 'lookup', 'lookup': {'name': 'get_live_agenda', 'query': 'agenda'}})
    assert ag.status_code == 200 and ag.json()['source_count'] == 4 and ag.json().get('plan_complete') is True
    ag_quotes = [s['quote'] for s in ag.json()['sources']]
    assert any('[Goal · active] Chốt kế hoạch release Q3' in t for t in ag_quotes)
    assert any('[Agenda · in_progress, current topic] Chốt lịch release Q3' in t for t in ag_quotes)
    assert any('[Agenda · pending] Phân công QA automation' in t for t in ag_quotes)
    assert not any('Secret item' in t or 'Bedrock Nova' in t for t in ag_quotes)

    conclusions = client.post(URL + '/agent', headers=HEADERS, json=q | {'operation': 'lookup', 'lookup': {'name': 'get_live_agenda', 'query': 'conclusions'}}).json()
    assert conclusions['source_count'] == 2
    assert any('[Conclusion · agreed]' in s['quote'] and s.get('segment_id') == 'seg-2' for s in conclusions['sources'])
    assert any('[Conclusion · proposed, provisional]' in s['quote'] for s in conclusions['sources'])

    questions = client.post(URL + '/agent', headers=HEADERS, json=q | {'operation': 'lookup', 'lookup': {'name': 'get_live_agenda', 'query': 'questions'}}).json()
    assert questions['source_count'] == 1 and '[Question · open]' in questions['sources'][0]['quote']

    tasks = client.post(URL + '/agent', headers=HEADERS, json=q | {'operation': 'lookup', 'lookup': {'name': 'get_live_agenda', 'query': 'tasks'}}).json()
    assert tasks['source_count'] == 1 and '(Assignee: Lan)' in tasks['sources'][0]['quote'] and '(Deadline: Thứ Sáu)' in tasks['sources'][0]['quote']

    all_items = client.post(URL + '/agent', headers=HEADERS, json=q | {'operation': 'lookup', 'lookup': {'name': 'get_live_agenda', 'query': 'all'}}).json()
    assert all_items['source_count'] == 8 and not any('Stale decision' in s['quote'] or 'Dropped task' in s['quote'] for s in all_items['sources'])

    # Final answer cites meeting_state and /sources revalidates + detects live state mutation.
    ans = client.post(URL + '/answer', headers=HEADERS, json=q | {'lookups': [{'name': 'get_live_agenda', 'query': 'agenda'}]})
    assert ans.status_code == 200 and 'Phân công QA automation' in ans.json()['text']
    cited = ans.json()['sources'][0]
    assert cited['kind'] == 'meeting_state'
    reval = client.post(URL + '/sources', headers=HEADERS, json={'sources': [{'key': cited['key'], 'fingerprint': cited['fingerprint']}]})
    assert reval.status_code == 200 and reval.json()['unavailable'] == 0 and reval.json()['sources'][0]['kind'] == 'meeting_state'

    # Mutating item status invalidates fingerprint on /sources and rejects mid-turn /answer with 409.
    state['mutate'] = lambda: live_state['items'][2].update(status='completed', revision=2)
    assert client.post(URL + '/answer', headers=HEADERS, json=q | {'lookups': [{'name': 'get_live_agenda', 'query': 'agenda'}]}).status_code == 409
    state['mutate'] = None
    assert client.post(URL + '/sources', headers=HEADERS, json={'sources': [{'key': cited['key'], 'fingerprint': cited['fingerprint']}]}) .json()['unavailable'] == 1

    # When Live Assist is unconfigured, tool is not offered and old sources are unavailable.
    live_state['configured'] = False
    ctx_unconf = client.post(URL + '/agent', headers=HEADERS, json=q | {'operation': 'context'})
    assert ctx_unconf.status_code == 200 and 'get_live_agenda' not in ctx_unconf.json()['available_tools']
    assert client.post(URL + '/sources', headers=HEADERS, json={'sources': [{'key': cited['key'], 'fingerprint': cited['fingerprint']}]}).json()['sources'] == []
