'use strict';
const crypto = require('node:crypto');
const {getConfig, checkOrigin, checkReadOrigin} = require('./config.cjs');
const {HttpError} = require('./errors.cjs');
const {securityHeaders, readJson, sendJson} = require('./http.cjs');
const identity = require('./identity.cjs');
const store = require('./store.cjs');
const solo=require('./solo-ranking.cjs'),sky=require('./sky-ranking.cjs'),color=require('./color-ranking.cjs'),war=require('./war.cjs'),rooftop=require('./rooftop.cjs'),trace=require('./trace-ranking.cjs'),submarine=require('./submarine.cjs');
const {requestFailure} = require('./diagnostics.cjs');
const {requestConfig} = require('./deadline.cjs');
const MAX_ROUND = 2147483647; // PostgreSQL integer storage limit, not a game-ending turn cap.
const MAX_WALLET_AMOUNT = 10000000000000; // Shared wallet representation; no separate game stake cap.

function invalid() { return new HttpError(400, '送信内容を確認してください。', 'INVALID_INPUT'); }
function exact(body, keys) {
  if (Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key))) throw invalid();
}
function integer(value, min, max) { return Number.isSafeInteger(value) && value >= min && value <= max; }
function uuid(value) { return typeof value === 'string' && identity.UUID.test(value); }
function stake(value) { return integer(value, 100, MAX_WALLET_AMOUNT) && value % 100 === 0; }
function code(value) { return typeof value === 'string' && /^[A-Z0-9]{6,10}$/.test(value); }
function mutationInput(action, body) {
  const fields = {create: ['stake'], join: ['code'], offer: ['matchId', 'stake'], ready: ['matchId', 'ready'],
    input: ['matchId', 'round', 'version', 'piece', 'angle', 'power'], formation: ['matchId', 'formation'], cancel: ['matchId']}[action];
  if (action === 'ready' && (Object.hasOwn(body, 'expectedHostOffer') || Object.hasOwn(body, 'expectedGuestOffer'))) {
    fields.push('expectedHostOffer', 'expectedGuestOffer');
  }
  exact(body, ['requestId', ...fields]);
  if (!uuid(body.requestId) || (fields.includes('matchId') && !uuid(body.matchId)) ||
      (fields.includes('stake') && !stake(body.stake)) || (fields.includes('code') && !code(body.code)) ||
      (fields.includes('expectedHostOffer') && (!stake(body.expectedHostOffer) || !stake(body.expectedGuestOffer))) ||
      (action === 'formation' && !integer(body.formation, 0, 2)) ||
      (action === 'ready' && body.ready !== true) || (action === 'input' &&
      (!integer(body.round, 1, MAX_ROUND) || body.version !== 2 || !integer(body.piece, 0, 7) || !integer(body.angle, 0, 359) || !integer(body.power, 0, 100)))) throw invalid();
  return body;
}
function lobbyInput(action, body, memberId) {
  const fields = {snapshot: [], heartbeat: [], leave: [], challenge: ['requestId', 'targetId', 'stake', 'formation'],
    accept: ['requestId', 'invitationId', 'stake', 'formation'], decline: ['requestId', 'invitationId'],
    invite_cancel: ['requestId', 'invitationId'], queue: ['requestId', 'stake', 'formation'], queue_cancel: ['requestId']}[action];
  if (!fields) throw invalid();
  const optionalFormation = ['challenge', 'accept', 'queue'].includes(action);
  exact(body, optionalFormation && !Object.hasOwn(body, 'formation') ? fields.filter(key => key !== 'formation') : fields);
  if ((fields.includes('requestId') && !uuid(body.requestId)) ||
      (fields.includes('targetId') && (!uuid(body.targetId) || body.targetId.toLowerCase() === memberId.toLowerCase())) ||
      (fields.includes('invitationId') && !uuid(body.invitationId)) ||
      (fields.includes('stake') && !stake(body.stake)) ||
      (Object.hasOwn(body, 'formation') && !integer(body.formation, 0, 2))) throw invalid();
  // The database chooses one common random layout. Keep the legacy RPC envelope
  // compatible while cached clients can still send their former preference.
  return optionalFormation && !Object.hasOwn(body, 'formation') ? {...body, formation: 0} : body;
}
function lobbyActor(req, member, config, auth = identity) {
  const token = auth.sessionToken(req, config);
  if (!identity.TOKEN.test(token || '')) throw new HttpError(401, 'ログインしてください。', 'AUTHENTICATION_REQUIRED');
  return {memberId: member.id, name: member.name, sessionId: crypto.createHmac('sha256', config.cookieSecret)
    .update('two-player-lobby-session\0' + token).digest('hex')};
}
function select(object, keys) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) return null;
  return Object.fromEntries(keys.filter(key => Object.hasOwn(object, key)).map(key => [key, object[key]]));
}
function stateDTO(state) {
  if (!state || !Array.isArray(state.players) || state.players.length !== 16 || !state.ball) return null;
  const point = value => value && Number.isFinite(value.x) && Number.isFinite(value.y) ? {x: value.x, y: value.y} : null;
  const players = state.players.map(point), ball = point(state.ball);
  return ball && players.every(Boolean) ? {players, ball} : null;
}
function matchDTO(match, summary = false) {
  if (!match) return null;
  const result = select(match, ['id', 'code', 'status', 'mode', 'turn', 'stake', 'pot', 'escrow', 'round', 'version', 'winner', 'reason', 'expiresAt', 'createdAt', 'updatedAt',
    'turnStartedAt', 'turnExpiresAt', 'serverNow']);
  for (const field of ['turnStartedAt', 'turnExpiresAt', 'serverNow']) {
    if (!Object.hasOwn(result, field)) continue;
    if (result[field] === null && field !== 'serverNow') continue;
    if (typeof result[field] !== 'string' || !Number.isFinite(Date.parse(result[field]))) {
      throw new HttpError(503, '対戦データを確認できませんでした。', 'INVALID_MATCH_STATE');
    }
  }
  if (Object.hasOwn(result, 'pot') && (!integer(result.pot, 0, 2 * MAX_WALLET_AMOUNT) || result.pot % 100 !== 0)) {
    throw new HttpError(503, '対戦データを確認できませんでした。', 'INVALID_MATCH_STATE');
  }
  for (const seat of ['host', 'guest']) {
    result[seat] = select(match[seat], ['memberId', 'name', 'offer', 'stake', 'formation', 'ready', 'inputLocked', 'cancelRequested', 'timeoutStreak']);
    if (result[seat] && Object.hasOwn(result[seat], 'timeoutStreak') &&
        !integer(result[seat].timeoutStreak, 0, 3)) {
      throw new HttpError(503, '時間切れの記録を確認できませんでした。', 'INVALID_MATCH_STATE');
    }
    if (result[seat] && Object.hasOwn(result[seat], 'stake') && result[seat].stake !== null && !stake(result[seat].stake)) {
      throw new HttpError(503, '対戦データを確認できませんでした。', 'INVALID_MATCH_STATE');
    }
  }
  result.formations = [match.host?.formation ?? 0, match.guest?.formation ?? 0];
  result.scores = select(match.scores, ['host', 'guest']);
  result.state = stateDTO(match.state);
  if (!summary && match.lastRound) {
    result.lastRound = select(match.lastRound, ['round', 'version', 'goal', 'resultHash']);
    result.lastRound.state = stateDTO(match.lastRound.state);
    // Inputs are revealed only in a completed round, never from a pending claim.
    result.lastRound.inputs = {host: select(match.lastRound.inputs?.host, ['piece', 'angle', 'power']), guest: select(match.lastRound.inputs?.guest, ['piece', 'angle', 'power'])};
    if (Array.isArray(match.lastRound.frames) && match.lastRound.frames.length <= 181) {
      result.lastRound.frames = match.lastRound.frames.map(stateDTO);
      if (result.lastRound.frames.some(frame => !frame)) throw new HttpError(503, '対戦データを確認できませんでした。', 'INVALID_MATCH_STATE');
    }
  }
  return result;
}
function publicDTO(result) {
  const output = {ok: true};
  if (Object.hasOwn(result, 'wallet')) output.wallet = select(result.wallet, ['balance', 'totalIncome', 'spent', 'walletRevision', 'gameNet', 'escrow']);
  if (Object.hasOwn(result, 'match')) output.match = matchDTO(result.match);
  if (Array.isArray(result.rooms)) output.rooms = result.rooms.slice(0, 20).map(room => matchDTO(room, true));
  return output;
}
function lobbyDTO(result, memberId) {
  const failed = () => new HttpError(503, '対戦相手を確認できませんでした。', 'INVALID_LOBBY_STATE');
  const value = result?.lobby;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.online) || value.online.length > 100 ||
      !Array.isArray(value.incoming) || value.incoming.length > 50 || !Array.isArray(value.outgoing) || value.outgoing.length > 50) throw failed();
  const person = raw => {
    if (!raw || !uuid(raw.memberId) || typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 20) throw failed();
    return {memberId: raw.memberId, name: raw.name};
  };
  const timestamp = raw => { if (typeof raw !== 'string' || !Number.isFinite(Date.parse(raw))) throw failed(); return raw; };
  const invitation = (raw, direction) => {
    if (!raw || !uuid(raw.id) || !stake(raw.stake) || !integer(raw.formation, 0, 2)) throw failed();
    return {id: raw.id, [direction]: person(raw[direction]), stake: raw.stake, formation: raw.formation,
      createdAt: timestamp(raw.createdAt), expiresAt: timestamp(raw.expiresAt)};
  };
  const online = value.online.map(raw => {
    if (typeof raw?.busy !== 'boolean') throw failed();
    return {...person(raw), busy: raw.busy};
  }).filter(raw => raw.memberId.toLowerCase() !== memberId.toLowerCase());
  if (new Set(online.map(raw => raw.memberId.toLowerCase())).size !== online.length) throw failed();
  let queue = null;
  if (value.queue !== null) {
    if (!value.queue || !integer(value.queue.position, 1, 500) || !stake(value.queue.stake) ||
        !integer(value.queue.formation, 0, 2)) throw failed();
    queue = {joinedAt: timestamp(value.queue.joinedAt), position: value.queue.position,
      stake: value.queue.stake, formation: value.queue.formation};
  }
  const output = publicDTO({...(Object.hasOwn(result, 'wallet') ? {wallet: result.wallet} : {}),
    ...(Object.hasOwn(result, 'match') ? {match: result.match} : {})});
  if (output.match) delete output.match.code;
  output.lobby = {online, queue, incoming: value.incoming.map(raw => invitation(raw, 'from')),
    outgoing: value.outgoing.map(raw => invitation(raw, 'to'))};
  return output;
}
function rankingDTO(result) {
  const invalidRanking = () => new HttpError(503, 'ランキングの内容を確認できませんでした。', 'INVALID_RANKING');
  if (!Array.isArray(result?.ranking) || result.ranking.length > 100) throw invalidRanking();
  const ranking = result.ranking.map((entry, index) => {
    if (!entry || !Number.isSafeInteger(entry.rank) || entry.rank !== index + 1 ||
        typeof entry.name !== 'string' || !entry.name.trim() || Array.from(entry.name).length > 20 ||
        !Number.isSafeInteger(entry.wins) || entry.wins < 1 ||
        !Number.isSafeInteger(entry.points) || entry.points < entry.wins || entry.points > entry.wins * 3 ||
        typeof entry.isYou !== 'boolean') throw invalidRanking();
    return {rank:entry.rank, name:entry.name, wins:entry.wins, points:entry.points, isYou:entry.isYou};
  });
  if (ranking.filter(entry => entry.isYou).length > 1) throw invalidRanking();
  for (let i = 1; i < ranking.length; i++) {
    const prior = ranking[i - 1], now = ranking[i];
    if (now.points > prior.points || (now.points === prior.points && now.wins > prior.wins)) throw invalidRanking();
  }
  return {ok:true, ranking};
}
// All stamps are fixed codes. Never allow browser-provided free text.
function stampDTO(raw) {
  const failed=()=>new HttpError(503,'スタンプを確認できませんでした。','INVALID_SOCIAL');
  if(!raw || typeof raw.id!=='string' || !/^[0-9]{1,18}$/.test(raw.id) ||
     !integer(raw.stampId,1,8) || typeof raw.fromName!=='string' ||
     !raw.fromName.trim() || raw.fromName.length>20 ||
     typeof raw.sentAt!=='string' || !Number.isFinite(Date.parse(raw.sentAt))) throw failed();
  return {id:raw.id,stampId:raw.stampId,fromName:raw.fromName,sentAt:raw.sentAt};
}
function socialDTO(result) {
  const raw=result?.social,failed=()=>new HttpError(503,'観戦情報を確認できませんでした。','INVALID_SOCIAL');
  if(!raw || !Array.isArray(raw.viewers) || raw.viewers.length>20 ||
     raw.viewers.some(name=>typeof name!=='string'||!name.trim()||name.length>20)) throw failed();
  return {viewers:raw.viewers.slice(),stamp:raw.stamp==null?null:stampDTO(raw.stamp)};
}
function liveGamesDTO(result) {
  const failed=()=>new HttpError(503,'試合一覧を確認できませんでした。','INVALID_SPECTATE');
  if(!Array.isArray(result?.games)||result.games.length>25)throw failed();
  const games=result.games.map(raw=>{
    if(!raw||!uuid(raw.id)||typeof raw.host!=='string'||!raw.host.trim()||raw.host.length>20||
       typeof raw.guest!=='string'||!raw.guest.trim()||raw.guest.length>20||
       !integer(raw.round,1,MAX_ROUND)||!integer(raw.scores?.host,0,3)||!integer(raw.scores?.guest,0,3))throw failed();
    return {id:raw.id,host:raw.host,guest:raw.guest,scores:{host:raw.scores.host,guest:raw.scores.guest},round:raw.round};
  });
  if(new Set(games.map(x=>x.id)).size!==games.length)throw failed();
  return {ok:true,games};
}
function spectateDTO(result) {
  const raw=result?.match,failed=()=>new HttpError(503,'観戦データを確認できませんでした。','INVALID_SPECTATE');
  if(!raw||!uuid(raw.id)||raw.status!=='playing'||!['host','guest'].includes(raw.turn)||
    !integer(raw.round,1,MAX_ROUND)||raw.version!==2 ||
    typeof raw.host?.name!=='string'||!raw.host.name.trim()||raw.host.name.length>20||
    typeof raw.guest?.name!=='string'||!raw.guest.name.trim()||raw.guest.name.length>20||
    !integer(raw.scores?.host,0,3)||!integer(raw.scores?.guest,0,3)||
    !stateDTO(raw.state)||
    !['turnStartedAt','turnExpiresAt','serverNow'].every(key=>typeof raw[key]==='string'&&Number.isFinite(Date.parse(raw[key]))))
    throw failed();
  const match={id:raw.id,status:'playing',turn:raw.turn,round:raw.round,version:2,
    host:{name:raw.host.name},guest:{name:raw.guest.name},scores:{host:raw.scores.host,guest:raw.scores.guest},
    state:stateDTO(raw.state),turnStartedAt:raw.turnStartedAt,turnExpiresAt:raw.turnExpiresAt,serverNow:raw.serverNow};
  if(raw.lastRound!=null){
    const last=raw.lastRound;
    if(!integer(last.round,1,MAX_ROUND)||last.round>=raw.round||
       ![null,'host','guest'].includes(last.goal)||!Array.isArray(last.frames)||last.frames.length>181||
       last.frames.some(frame=>!stateDTO(frame)))throw failed();
    match.lastRound={round:last.round,goal:last.goal,frames:last.frames.map(stateDTO)};
  }
  return {ok:true,match,social:socialDTO(result)};
}
function resolutionId(claim) {
  const hex = crypto.createHash('sha256').update('two-player-resolution\0' + claim.claimToken).digest('hex');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-4' + hex.slice(13, 16) + '-8' + hex.slice(17, 20) + '-' + hex.slice(20, 32);
}
function requestUrl(req) {
  if (typeof req.url !== 'string' || req.url.length > 1024) throw new HttpError(414, 'URLが長すぎます。', 'URL_TOO_LONG');
  const url = new URL(req.url, 'http://localhost');
  const routes = url.searchParams.getAll('route');
  const metadata = req.query?.route;
  if (routes.length > 1 || (metadata !== undefined && typeof metadata !== 'string')) throw invalid();
  if (routes.length && metadata !== undefined && routes[0] !== metadata) throw invalid();
  const route = routes[0] ?? metadata;
  if (route !== undefined) {
    if (!/^(?:session|login|logout|rooms|rooms\/join|match|offer|ready|formation|input|cancel|ranking|(?:solo|sky|color)\/(?:ranking|start|finish)|war\/(?:poll|fire|pass|leave)|rooftop\/(?:poll|invite|accept|decline|cancel|ready|cover|peek|fire|return|leave)|trace\/(?:ranking|start|submit|next)|submarine\/(?:poll|invite|accept|decline|cancel|ready|fire|return|leave)|kabu\/(?:state|trade)|watch(?:\/games|\/leave)?|social\/(?:feed|stamp)|lobby(?:\/(?:heartbeat|leave))?|challenge(?:\/(?:accept|decline|cancel))?|queue(?:\/cancel)?)$/.test(route)) throw invalid();
    const pathname = '/api/' + route;
    if (!['/api/index', '/api/index.js', pathname].includes(url.pathname)) throw invalid();
    url.pathname = pathname;
    url.searchParams.delete('route');
    // Vercel also forwards the source /api/:path* capture into the query.
    // Consume that exact routing metadata, never arbitrary client selectors.
    const captures = url.searchParams.getAll('path');
    if (captures.length) {
      if (captures.length !== 1 || captures[0] !== route) throw invalid();
      url.searchParams.delete('path');
    }
  }
  return url;
}
function createHandler(overrides = {}) {
  const configFor = overrides.getConfig || getConfig;
  const auth = {...identity, ...overrides.identity};
  const rpc = overrides.rpc || store.rpc;
  const lobbyRpc = overrides.lobbyRpc || store.lobbyRpc;
  const rankingRpc = overrides.rankingRpc || store.rankingRpc;
  const soloRpc=overrides.soloRpc||store.soloRpc;
  const skyRpc=overrides.skyRpc||store.skyRpc;
  const colorRpc=overrides.colorRpc||store.colorRpc,warRpc=overrides.warRpc||store.warRpc;
  const rooftopRpc=overrides.rooftopRpc||store.rooftopRpc;
  const traceRpc=overrides.traceRpc||store.traceRpc,submarineRpc=overrides.submarineRpc||store.submarineRpc,kabuRpc=overrides.kabuRpc||store.kabuRpc;
  const socialRpc = overrides.socialRpc || store.socialRpc;
  const simulate = overrides.simulate || ((state, inputs, formations) => require('../public/physics.js').simulate(state, inputs, formations));
  async function processResult(result, member, config) {
    if (!result._processing) return result;
    const claim = result._processing;
    if (!claim || claim.version !== 2 || !uuid(claim.matchId) || !integer(claim.round, 1, MAX_ROUND) ||
        typeof claim.claimToken !== 'string' || claim.claimToken.length > 200 || !claim.inputs?.host || !claim.inputs?.guest) {
      throw new HttpError(503, '対戦データを確認できませんでした。', 'INVALID_MATCH_STATE');
    }
    const formations = claim.formations ?? [result.match?.host?.formation ?? 0, result.match?.guest?.formation ?? 0];
    if (!Array.isArray(formations) || formations.length !== 2 || formations.some(value => !integer(value, 0, 2))) {
      throw new HttpError(503, '対戦データを確認できませんでした。', 'INVALID_MATCH_STATE');
    }
    const outcome = simulate(claim.state, [claim.inputs.host, claim.inputs.guest], formations);
    if (!stateDTO(outcome.state) || !Array.isArray(outcome.frames) || outcome.frames.length > 181 ||
        ![0, 1, null].includes(outcome.goal) || Buffer.byteLength(JSON.stringify(outcome.frames)) > 220 * 1024) {
      throw new HttpError(503, '対戦の計算を完了できませんでした。', 'SIMULATION_UNAVAILABLE');
    }
    return rpc('resolve', {memberId: member.id, name: member.name, requestId: resolutionId(claim),
      matchId: claim.matchId, round: claim.round, version: claim.version, claimToken: claim.claimToken,
      state: outcome.state, frames: outcome.frames, goal: outcome.goal === 0 ? 'host' : outcome.goal === 1 ? 'guest' : null}, config);
  }
  return async function handler(req, res) {
    securityHeaders(res);
    const started = performance.now();
    let diagnosticPath;
    const diagnosticContext = {phase: 'auth'};
    try {
      const url = requestUrl(req);
      diagnosticPath = url.pathname;
      const captures = url.searchParams.getAll('path');
      diagnosticContext.hasPathCapture = captures.length > 0;
      diagnosticContext.pathMatchesRoute = captures.length === 1 && captures[0] === url.pathname.slice(5);
      diagnosticContext.queryKeyCount = url.searchParams.size;
      diagnosticContext.otherQueryCount = url.searchParams.size - captures.length;
      const routes = {'/api/session': ['GET'], '/api/login': ['POST'], '/api/logout': ['POST'], '/api/rooms': ['GET', 'POST'],
        '/api/rooms/join': ['POST'], '/api/match': ['GET'], '/api/ranking': ['GET'], '/api/kabu/state':['POST'], '/api/kabu/trade':['POST'], '/api/trace/ranking':['POST'], '/api/trace/start':['POST'], '/api/trace/submit':['POST'], '/api/trace/next':['POST'], '/api/submarine/poll':['POST'], '/api/submarine/invite':['POST'], '/api/submarine/accept':['POST'], '/api/submarine/decline':['POST'], '/api/submarine/cancel':['POST'], '/api/submarine/ready':['POST'], '/api/submarine/fire':['POST'], '/api/submarine/return':['POST'], '/api/submarine/leave':['POST'], '/api/rooftop/poll':['POST'], '/api/rooftop/invite':['POST'], '/api/rooftop/accept':['POST'], '/api/rooftop/decline':['POST'], '/api/rooftop/cancel':['POST'], '/api/rooftop/ready':['POST'], '/api/rooftop/cover':['POST'], '/api/rooftop/peek':['POST'], '/api/rooftop/fire':['POST'], '/api/rooftop/return':['POST'], '/api/rooftop/leave':['POST'], '/api/war/poll':['POST'], '/api/war/fire':['POST'], '/api/war/pass':['POST'], '/api/war/leave':['POST'], '/api/color/ranking':['GET'], '/api/color/start':['POST'], '/api/color/finish':['POST'], '/api/sky/ranking':['GET'], '/api/sky/start':['POST'], '/api/sky/finish':['POST'], '/api/solo/ranking':['GET'], '/api/solo/start':['POST'], '/api/solo/finish':['POST'], '/api/watch/games': ['GET'], '/api/watch': ['GET'], '/api/watch/leave': ['POST'], '/api/social/feed': ['GET'], '/api/social/stamp': ['POST'], '/api/offer': ['POST'], '/api/ready': ['POST'], '/api/formation': ['POST'], '/api/input': ['POST'], '/api/cancel': ['POST'],
        '/api/lobby': ['GET'], '/api/lobby/heartbeat': ['POST'], '/api/lobby/leave': ['POST'], '/api/challenge': ['POST'],
        '/api/challenge/accept': ['POST'], '/api/challenge/decline': ['POST'], '/api/challenge/cancel': ['POST'], '/api/queue': ['POST'], '/api/queue/cancel': ['POST']};
      const allowed = routes[url.pathname];
      if (!allowed) throw new HttpError(404, '見つかりません。', 'NOT_FOUND');
      if (!allowed.includes(req.method)) { res.setHeader('Allow', allowed.join(', ')); throw new HttpError(405, 'この操作には対応していません。', 'METHOD_NOT_ALLOWED'); }
      const config = requestConfig(configFor());
      if (req.method === 'POST') checkOrigin(req, config); else checkReadOrigin(req, config);
      // The old random queue is retired; keep cancellation for outstanding legacy entries.
      if (url.pathname === '/api/queue' && !(process.env.NODE_ENV==='test' && overrides.legacyQueueRegression===true)) throw new HttpError(410,'ランダム対戦は終了しました。相手を指定してください。','RANDOM_MATCH_RETIRED');
      if (url.pathname === '/api/session' && !auth.sessionToken(req, config)) return sendJson(res, 200, {ok: true, user: null, wallet: null});
      if (url.pathname === '/api/login') {
        const body = await readJson(req);
        if (Object.hasOwn(body,'adminGrant')) {
          exact(body,['adminGrant']);
          if(typeof body.adminGrant!=='string'||!identity.TOKEN.test(body.adminGrant))throw invalid();
          const result=await auth.callIdentity('login',{adminGrant:body.adminGrant},config);
          const wallet=await rpc('wallet',{memberId:result.member.id,name:result.member.name},config);
          auth.setSession(res,result.token,result.expiresAt,config);
          return sendJson(res,200,{...publicDTO(wallet),user:result.member});
        }
        exact(body, Object.hasOwn(body,'cohortCode')?['attendanceNo','pin','cohortCode']:['attendanceNo','pin']);
        if(Object.hasOwn(body,'cohortCode')&&!['202511','202612'].includes(body.cohortCode))throw invalid();
        const attendanceNo = typeof body.attendanceNo === 'string' && /^\d{1,2}$/.test(body.attendanceNo) ? Number(body.attendanceNo) : body.attendanceNo;
        if ((!integer(attendanceNo, 1, body.cohortCode==='202612'?42:40) && !(body.cohortCode!=='202612'&&attendanceNo===99)) || typeof body.pin !== 'string' || !/^\d{4}$/.test(body.pin)) throw invalid();
        const result = await auth.callIdentity('login', {attendanceNumber: attendanceNo, accountPin: body.pin, attemptId: auth.attemptIdentity(req, res, config),...(body.cohortCode?{cohortCode:body.cohortCode}:{})}, config);
        auth.setSession(res, result.token, result.expiresAt, config);
        const wallet = await rpc('wallet', {memberId: result.member.id, name: result.member.name}, config);
        return sendJson(res, 200, {...publicDTO(wallet), user: result.member});
      }
      if (url.pathname === '/api/logout') {
        const body = await readJson(req); exact(body, []);
        const token = auth.sessionToken(req, config);
        try {
          if (token) {
            // Verify the actor before touching presence. A per-session tombstone
            // prevents a heartbeat already waiting on the database from reviving
            // this session after logout. Cleanup failure never traps the cookie.
            try {
              const member = await auth.requireMember(req, res, config);
              await lobbyRpc('logout', lobbyActor(req, member, config, auth), config, {timeoutMs: 2000});
            } catch { /* Presence also expires without heartbeats. */ }
            await auth.callIdentity('logout', {token}, config);
          }
        }
        finally { auth.clearSession(res, config); }
        return sendJson(res, 200, {ok: true});
      }
      const member = await auth.requireMember(req, res, config);
      const actor = {memberId: member.id, name: member.name};
      const lobbyAction = {'/api/lobby': 'snapshot', '/api/lobby/heartbeat': 'heartbeat', '/api/lobby/leave': 'leave',
        '/api/challenge': 'challenge', '/api/challenge/accept': 'accept', '/api/challenge/decline': 'decline',
        '/api/challenge/cancel': 'invite_cancel', '/api/queue': 'queue', '/api/queue/cancel': 'queue_cancel'}[url.pathname];
      if (lobbyAction) {
        diagnosticContext.phase = 'query';
        if (url.search) throw invalid();
        diagnosticContext.phase = 'input';
        const input = lobbyInput(lobbyAction, req.method === 'GET' ? {} : await readJson(req), member.id);
        diagnosticContext.phase = 'rpc';
        const result = await lobbyRpc(lobbyAction, {...input, ...lobbyActor(req, member, config, auth)}, config);
        // Resolving an abandoned shot returns game fields only. Keep the
        // already bounded lobby snapshot while the allowlist removes claims.
        const processed = await processResult(result, member, config);
        diagnosticContext.phase = 'dto';
        return sendJson(res, 200, lobbyDTO({...result, ...processed}, member.id));
      }
      if (url.pathname === '/api/watch/games') {
        if(url.search)throw invalid();
        return sendJson(res,200,liveGamesDTO(await socialRpc('list',actor,config)));
      }
      if (url.pathname === '/api/watch') {
        const params=[...url.searchParams];
        if(params.length!==2||!uuid(url.searchParams.get('matchId'))||
          !/^[0-9]{1,10}$/.test(url.searchParams.get('afterRound')||'')||
          Number(url.searchParams.get('afterRound'))>MAX_ROUND ||
          new Set(params.map(x=>x[0])).size!==2 ||
          params.some(x=>!['matchId','afterRound'].includes(x[0])))throw invalid();
        const result=await socialRpc('watch',{...actor,matchId:url.searchParams.get('matchId'),
          afterRound:Number(url.searchParams.get('afterRound'))},config);
        return sendJson(res,200,spectateDTO(result));
      }
      if(url.pathname==='/api/social/feed'){
        const params=[...url.searchParams];
        if(params.length!==1||params[0][0]!=='matchId'||!uuid(params[0][1]))throw invalid();
        return sendJson(res,200,{ok:true,social:socialDTO(await socialRpc('feed',{...actor,matchId:params[0][1]},config))});
      }
      if(url.pathname==='/api/social/stamp'){
        if(url.search)throw invalid();
        const body=await readJson(req);exact(body,['matchId','stampId']);
        if(!uuid(body.matchId)||!integer(body.stampId,1,8))throw invalid();
        const result=await socialRpc('stamp',{...actor,...body},config);
        return sendJson(res,200,{ok:true,stamp:stampDTO(result.stamp)});
      }
      if(url.pathname==='/api/watch/leave'){
        if(url.search)throw invalid();
        const body=await readJson(req);exact(body,['matchId']);
        if(!uuid(body.matchId))throw invalid();
        await socialRpc('leave',{...actor,matchId:body.matchId},config);
        return sendJson(res,200,{ok:true});
      }
      if(url.pathname.startsWith('/api/kabu/')){
        if(url.search)throw invalid();
        const action=url.pathname.split('/').at(-1),body=await readJson(req,2048);
        exact(body,action==='trade'?['requestId','side','quantity','owner']:[]);
        if(action==='trade'&&(!uuid(body.requestId)||body.owner!==member.id||!['buy','sell'].includes(body.side)||!integer(body.quantity,1,1000000)))throw invalid();
        const {owner,...order}=body;
        return sendJson(res,200,{...await kabuRpc(action,{...actor,...order},config),you:member.id});
      }
      if(url.pathname.startsWith('/api/trace/')){
        if(url.search)throw invalid();const action=url.pathname.split('/').at(-1),body=await readJson(req,32768);
        exact(body,action==='ranking'||action==='start'?['course']:action==='submit'?['token','strokes']:['token']);
        if(action==='ranking'||action==='start'){if(!integer(body.course,1,4))throw invalid();if(action==='ranking')return sendJson(res,200,trace.dto(await traceRpc('list',{...actor,course:body.course},config)));return sendJson(res,200,trace.issue(member.id,config.rpcSecret,body.course));}
        if(action==='next')return sendJson(res,200,trace.next(member.id,config.rpcSecret,body.token));
        const result=trace.submit(member.id,config.rpcSecret,body);
        if(result.complete)Object.assign(result,trace.dto(await traceRpc('submit',{...actor,course:result.course,score:result.average},config)));
        return sendJson(res,200,result);
      }
      if(url.pathname.startsWith('/api/submarine/')){
        if(url.search)throw invalid();const action=url.pathname.split('/').at(-1),body=await readJson(req,2048);
        const fields=action==='invite'?['targetId']:['accept','decline','cancel'].includes(action)?['inviteId']:action==='return'?['matchId']:['poll','leave'].includes(action)?[]:['matchId','seq',...(action==='ready'?['ships']:['cell','event'])];
        exact(body,fields);for(const k of ['targetId','inviteId','matchId'])if(fields.includes(k)&&!uuid(body[k]))throw invalid();
        if(fields.includes('seq')&&!integer(body.seq,1,1000000))throw invalid();
        if(action==='ready'&&!submarine.validFleet(body.ships))throw invalid();
        if(action==='fire'&&(!integer(body.cell,0,49)||!integer(body.event,0,1000000)))throw invalid();
        return sendJson(res,200,await submarine.handle(submarineRpc,action,actor,body,config));
      }
      if(url.pathname.startsWith('/api/rooftop/')){
        if(url.search)throw invalid();const action=url.pathname.split('/').at(-1),body=await readJson(req,2048);
        const fields=action==='invite'?['targetId']:['accept','decline','cancel'].includes(action)?['inviteId']:action==='return'?['matchId']:['poll','leave'].includes(action)?[]:['matchId','round','seq',...(action==='ready'?['landscape']:action==='peek'?['direction']:[])];
        exact(body,fields);
        for(const key of ['targetId','inviteId','matchId'])if(fields.includes(key)&&!uuid(body[key]))throw invalid();
        if(fields.includes('round')&&(!integer(body.round,1,3)||!integer(body.seq,1,1000000)))throw invalid();
        if(action==='ready'&&body.landscape!==true)throw invalid();
        if(action==='peek'&&!['left','right','up'].includes(body.direction))throw invalid();
        return sendJson(res,200,await rooftop.handle(rooftopRpc,action,actor,body,config));
      }
      if(url.pathname.startsWith('/api/war/')){
        if(url.search)throw invalid();const action=url.pathname.split('/').at(-1),body=await readJson(req,2048);
        exact(body,action==='fire'?['serial','equation','direction']:action==='pass'?['serial']:[]);
        if((action==='fire'||action==='pass')&&!integer(body.serial,0,Number.MAX_SAFE_INTEGER))throw invalid();
        if(action==='fire'&&(typeof body.equation!=='string'||body.equation.length>120||![1,-1].includes(body.direction)))throw invalid();
        return sendJson(res,200,await war.handle(warRpc,action,actor,body,config));
      }
      if(url.pathname.startsWith('/api/color/')){
        if(url.search)throw invalid();
        if(url.pathname==='/api/color/ranking')return sendJson(res,200,color.dto(await colorRpc('list',actor,config)));
        const body=await readJson(req,16384);
        if(url.pathname==='/api/color/start'){exact(body,[]);return sendJson(res,200,{ok:true,...color.issue(member.id,config.rpcSecret)});}
        const time_ms=color.verify(member.id,config.rpcSecret,body);
        return sendJson(res,200,{...color.dto(await colorRpc('submit',{...actor,time_ms},config)),time_ms});
      }
      if(url.pathname.startsWith('/api/sky/')){
        if(url.search)throw invalid();
        if(url.pathname==='/api/sky/ranking')return sendJson(res,200,sky.dto(await skyRpc('list',actor,config)));
        const body=await readJson(req,16384);
        if(url.pathname==='/api/sky/start'){exact(body,[]);return sendJson(res,200,{ok:true,...sky.issue(member.id,config.rpcSecret)});}
        const score=sky.verify(member.id,config.rpcSecret,body);
        return sendJson(res,200,{...sky.dto(await skyRpc('submit',{...actor,score},config)),score});
      }
      if(url.pathname.startsWith('/api/solo/')){
        if(url.search)throw invalid();
        if(url.pathname==='/api/solo/ranking')return sendJson(res,200,solo.dto(await soloRpc('list',actor,config)));
        const body=await readJson(req,16384);
        if(url.pathname==='/api/solo/start'){exact(body,[]);return sendJson(res,200,{ok:true,...solo.issue(member.id,config.rpcSecret)});}
        const score=solo.verify(member.id,config.rpcSecret,body);
        return sendJson(res,200,{...solo.dto(await soloRpc('submit',{...actor,score},config)),score});
      }
      if (url.pathname === '/api/ranking') {
        if (url.search) throw invalid();
        return sendJson(res, 200, rankingDTO(await rankingRpc('list', actor, config)));
      }
      if (url.pathname === '/api/session') return sendJson(res, 200, {...publicDTO(await rpc('wallet', actor, config)), user: member});
      if (url.pathname === '/api/rooms' && req.method === 'GET') return sendJson(res, 200, publicDTO(await rpc('list', actor, config)));
      if (url.pathname === '/api/match') {
        const parameters = [...url.searchParams];
        if (parameters.length !== 1 || !['code', 'matchId'].includes(parameters[0][0]) ||
            (parameters[0][0] === 'code' ? !code(parameters[0][1]) : !uuid(parameters[0][1]))) throw invalid();
        const result = await rpc('state', {...actor, [parameters[0][0]]: parameters[0][1]}, config);
        return sendJson(res, 200, publicDTO(await processResult(result, member, config)));
      }
      const action = {'/api/rooms': 'create', '/api/rooms/join': 'join', '/api/offer': 'offer', '/api/ready': 'ready', '/api/formation': 'formation', '/api/input': 'input', '/api/cancel': 'cancel'}[url.pathname];
      const input = mutationInput(action, await readJson(req));
      const result = await rpc(action, {...input, ...actor}, config);
      return sendJson(res, 200, publicDTO(await processResult(result, member, config)));
    } catch (error) {
      const known = error instanceof HttpError;
      requestFailure(diagnosticPath, req.method, started, known ? error.status : 503, known ? error.code : 'SERVICE_UNAVAILABLE', diagnosticContext);
      if (known && error.retryAfter) res.setHeader('Retry-After', String(error.retryAfter));
      if (!res.writableEnded) sendJson(res, known ? error.status : 503, {ok: false, error: {
        code: known ? error.code : 'SERVICE_UNAVAILABLE', message: known ? error.message : '処理を完了できませんでした。時間をおいて再試行してください。'}});
    }
  };
}
module.exports = {createHandler, mutationInput, lobbyInput, lobbyActor, publicDTO, lobbyDTO, rankingDTO, stampDTO, socialDTO, liveGamesDTO, spectateDTO, stateDTO, requestUrl};
