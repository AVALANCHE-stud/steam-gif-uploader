// Эта функция целиком переносится во вкладку steamcommunity.com/chat/ через
// chrome.scripting.executeScript (world: MAIN) и говорит с Steam через уже открытое
// и авторизованное CM-соединение веб-чата. Логин, куки и токены страница не отдаёт:
// наружу уходят только steamid, ответы Steam и адрес для PUT файла.
// Функция должна быть самодостаточной: замыкания из app.js сюда не попадают.
async function steamTask(op, arg) {
  const app = window.g_FriendsUIApp;
  const cm = app && app.m_CMInterface;
  const loggedIn = () => {
    try { return !!(cm && cm.BIsConnected() && cm.m_bLoggedOn); } catch (e) { return false; }
  };

  if (op === 'status') {
    if (!loggedIn()) return { ok: false };
    let name = '';
    try { name = String(app.FriendStore.self.persona.m_strPlayerName || '').slice(0, 64); } catch (e) {}
    return { ok: true, steamid: cm.m_steamid.ConvertTo64BitString(), name };
  }
  if (!loggedIn()) throw new Error('NOT_LOGGED_IN');
  if (arg.steamid !== cm.m_steamid.ConvertTo64BitString()) throw new Error('ACCOUNT_CHANGED');

  // --- protobuf: ровно столько, сколько нужно этим трём сообщениям ---
  const enc = new TextEncoder(), dec = new TextDecoder();
  const cat = (list) => {
    const out = new Uint8Array(list.reduce((s, a) => s + a.length, 0));
    let p = 0; for (const a of list) { out.set(a, p); p += a.length; }
    return out;
  };
  const varint = (v) => {
    let n = BigInt.asUintN(64, BigInt(v)); const b = [];
    for (;;) { const low = Number(n & 0x7fn); n >>= 7n; if (n) b.push(low | 0x80); else { b.push(low); break; } }
    return Uint8Array.from(b);
  };
  // fields: [номер, тип, значение]; тип 'v' varint, 'f' fixed64, 's' строка/байты
  const pack = (fields) => cat(fields.flatMap(([id, kind, val]) => {
    if (kind === 'v') return [varint(id * 8), varint(val)];
    if (kind === 'f') {
      const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, BigInt(val)), true);
      return [varint(id * 8 + 1), b];
    }
    const raw = typeof val === 'string' ? enc.encode(val) : val;
    return [varint(id * 8 + 2), varint(raw.length), raw];
  }));
  const unpack = (buf) => {
    const res = {}; let p = 0;
    const rv = () => {
      let n = 0n, s = 0n;
      for (;;) {
        if (p >= buf.length || s > 63n) throw new Error('BAD_PROTOBUF');
        const b = buf[p++]; n |= BigInt(b & 0x7f) << s; s += 7n;
        if (!(b & 0x80)) return n;
      }
    };
    while (p < buf.length) {
      const tag = Number(rv()), id = tag >>> 3, w = tag & 7; let val;
      if (w === 0) val = rv();
      else if (w === 1 || w === 5) {
        const len = w === 1 ? 8 : 4;
        if (p + len > buf.length) throw new Error('BAD_PROTOBUF');
        const dv = new DataView(buf.buffer, buf.byteOffset + p, len);
        val = w === 1 ? dv.getBigUint64(0, true) : BigInt(dv.getUint32(0, true)); p += len;
      } else if (w === 2) {
        const len = Number(rv());
        if (p + len > buf.length) throw new Error('BAD_PROTOBUF');
        val = buf.subarray(p, p + len); p += len;
      } else throw new Error('BAD_PROTOBUF');
      (res[id] = res[id] || []).push(val);
    }
    return res;
  };
  const str = (v) => (v ? dec.decode(v) : '');

  // --- одно подключение на вкладку, переживает повторные вызовы executeScript ---
  let link = window.__avalancheGifLink;
  if (!link || link.socket !== cm.m_Socket) {
    if (link) link.detach();
    const socket = cm.m_Socket;
    const waiting = new Map();
    let job = BigInt(Date.now()) * 1000n;
    const route = async (buf, depth) => {
      if (depth > 4 || buf.length < 8) return;
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const emsg = dv.getUint32(0, true) & 0x7fffffff, hlen = dv.getUint32(4, true);
      if (8 + hlen > buf.length) return;
      const head = unpack(buf.subarray(8, 8 + hlen)), body = buf.subarray(8 + hlen);
      if (emsg === 1) { // Multi: пачка сообщений, иногда в gzip
        const multi = unpack(body); let inner = multi[2] && multi[2][0];
        if (!inner) return;
        if (multi[1] && multi[1][0] > 0n) {
          const s = new Blob([inner]).stream().pipeThrough(new DecompressionStream('gzip'));
          inner = new Uint8Array(await new Response(s).arrayBuffer());
        }
        for (let p = 0; p + 4 <= inner.length;) {
          const n = new DataView(inner.buffer, inner.byteOffset + p, 4).getUint32(0, true); p += 4;
          if (!n || p + n > inner.length) return;
          await route(inner.subarray(p, p + n), depth + 1); p += n;
        }
        return;
      }
      const target = head[11] && head[11][0];
      const w = target !== undefined && waiting.get(target.toString());
      if (!w) return;
      waiting.delete(target.toString()); clearTimeout(w.timer);
      try { w.resolve({ emsg, eresult: Number(head[13] ? head[13][0] : 1n), body: unpack(body) }); }
      catch (e) { w.reject(e); }
    };
    const onMessage = (ev) => {
      Promise.resolve(ev.data instanceof Blob ? ev.data.arrayBuffer() : ev.data)
        .then((d) => route(new Uint8Array(d), 0)).catch(() => {});
    };
    const onClose = () => { for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(new Error('SOCKET_CLOSED')); } waiting.clear(); };
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    link = window.__avalancheGifLink = {
      socket,
      detach() { socket.removeEventListener('message', onMessage); socket.removeEventListener('close', onClose); onClose(); },
      send(emsg, method, fields, timeoutMs) {
        return new Promise((resolve, reject) => {
          if (socket.readyState !== 1) return reject(new Error('SOCKET_CLOSED'));
          const id = (++job).toString();
          const headFields = [[1, 'f', cm.m_steamid.ConvertTo64BitString()], [2, 'v', cm.m_Session.m_nSessionID], [10, 'f', id]];
          if (method) headFields.push([12, 's', method]);
          const head = pack(headFields), body = pack(fields), pre = new Uint8Array(8);
          const dv = new DataView(pre.buffer);
          dv.setUint32(0, (emsg | 0x80000000) >>> 0, true); dv.setUint32(4, head.length, true);
          const timer = setTimeout(() => { waiting.delete(id); reject(new Error('STEAM_TIMEOUT')); }, timeoutMs);
          waiting.set(id, { resolve, reject, timer });
          socket.send(cat([pre, head, body]));
        });
      },
    };
  }
  // EMsg 151 = вызов сервисного метода Steam (ServiceMethodCallFromClient)
  const call = (method, fields) => link.send(151, method, fields, 60000);

  // arg.target: { cloud, consumer, fileType, workshop, previewOnly } — см. TARGETS в app.js
  const tg = arg.target || {};

  if (op === 'begin') { // Cloud.BeginHTTPUpload: Steam выдаёт подписанный адрес для PUT
    const r = await call('Cloud.BeginHTTPUpload#1', [
      [1, 'v', tg.cloud], [2, 'v', arg.size], [3, 's', arg.filename], [4, 's', arg.sha], [5, 'v', 0],
    ]);
    if (r.eresult !== 1) return { eresult: r.eresult };
    const b = r.body;
    return {
      eresult: 1,
      https: b[5] ? b[5][0] === 1n : false,
      host: str(b[3] && b[3][0]),
      path: str(b[4] && b[4][0]),
      headers: (b[6] || []).map((h) => { const x = unpack(h); return [str(x[1] && x[1][0]), str(x[2] && x[2][0])]; }),
    };
  }
  if (op === 'commit') { // Cloud.CommitHTTPUpload: подтверждаем (или отменяем) файл в облаке
    const r = await call('Cloud.CommitHTTPUpload#1', [
      [1, 'v', arg.ok ? 1 : 0], [2, 'v', tg.cloud], [3, 's', arg.sha], [4, 's', arg.filename],
    ]);
    return { eresult: r.eresult, committed: !!(r.body[1] && r.body[1][0] === 1n) };
  }
  if (op === 'publish') { // EMsg 7311: публикация файла облака как элемента сообщества
    // Поля: 1 облачное приложение, 2 файл, 3 превью, 4 приложение-потребитель, 5 название,
    // 6 описание, 9 «файл мастерской», 10 видимость (0 = публично), 11 тип файла.
    const r = await link.send(7311, null, [
      [1, 'v', tg.cloud], [2, 's', tg.previewOnly ? '' : arg.filename], [3, 's', arg.filename], [4, 'v', tg.consumer],
      [5, 's', arg.title], [6, 's', ''], [9, 'v', tg.workshop ? 1 : 0], [10, 'v', 0], [11, 'v', tg.fileType],
      [12, 's', ''], [13, 'v', 0], [14, 's', ''], [15, 's', ''],
    ], 60000);
    const id = r.body[2] && r.body[2][0];
    return { emsg: r.emsg, eresult: Number(r.body[1] ? r.body[1][0] : 0n), id: id ? id.toString() : '' };
  }
  if (op === 'resize') { // PublishedFile.Update: размер 1000x1 растягивает картинку на всю ширину витрины
    const r = await call('PublishedFile.Update#1', [
      [1, 'v', tg.consumer], [2, 'f', arg.id], [15, 'v', 1000], [16, 'v', 1],
    ]);
    return { eresult: r.eresult };
  }
  throw new Error('UNKNOWN_OP');
}
