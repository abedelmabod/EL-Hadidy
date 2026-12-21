import { watchReset, notifyReset } from './_device-reset-notice.js';
import { deviceProof, DeviceBindingError } from './_device-binding.js';
import { getDatabase, HttpError, identify, requireDeviceManager } from './_quiz-server.js';
import { claimSession, clientPlatform, releaseSession, resetStudentDevices, verifySession, verifyLegacyMobileSession } from './_student-session.js';
import { deviceSessionMessage, logDeviceSessionRejection } from './_device-session-diagnostics.js';
import { readDeviceStatuses } from './_device-status.js';
import { setDesktopPermission, setStudentBan } from './_student-access.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  let action;
  try {
    const database = await getDatabase();
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    action = body.action;
    if (['verify', 'logout', 'watch'].includes(body.action) && req.headers['x-student-session']) {
      const session = await verifySession(database, req.headers, deviceProof(req.headers), { allowExpired: body.action === 'logout' });
      if (body.action === 'watch') {
        if (clientPlatform(req.headers) !== 'windows') throw new HttpError(400, 'طلب غير صالح.');
        await watchReset(session.profile.id || session.uid, res,
          () => verifySession(database, req.headers, deviceProof(req.headers)));
        if (res.destroyed) return;
        return res.status(200).json({ ok: true, watched: true });
      }
      if (body.action === 'logout') await releaseSession(database, session);
      return res.status(200).json({ ok: true });
    }
    // Session claims and administrative actions always require a Firebase identity.
    const identity = await identify({ ...req, headers: { ...req.headers, 'x-student-session': undefined } });
    if (body.action === 'statuses') {
      await requireDeviceManager(identity);
      if (!Array.isArray(body.studentUids) || !body.studentUids.length || body.studentUids.length > 200
        || body.studentUids.some((uid) => typeof uid !== 'string' || !uid || uid.length > 128)) {
        throw new HttpError(400, 'قائمة الطلاب غير صالحة.');
      }
      return res.status(200).json({ ok: true, statuses: await readDeviceStatuses(database, [...new Set(body.studentUids)]) });
    } else if (body.action === 'reset') {
      await requireDeviceManager(identity);
      if (typeof body.studentId !== 'string' || !body.studentId || body.studentId.length > 128) {
        throw new HttpError(400, 'الطالب مطلوب.');
      }
      const student = await identity.store.collection('students').doc(body.studentId).get();
      if (!student.exists) throw new HttpError(404, 'الطالب غير موجود.');
      await resetStudentDevices(database, student.data().authUid || student.id);
      await notifyReset(student.ref);
    } else if (['endSession', 'allowDesktop', 'setBan'].includes(body.action)) {
      await requireDeviceManager(identity);
      if (typeof body.studentId !== 'string' || !body.studentId || body.studentId.length > 128) throw new HttpError(400, 'الطالب مطلوب.');
      const student = await identity.store.collection('students').doc(body.studentId).get();
      if (!student.exists) throw new HttpError(404, 'الطالب غير موجود.');
      const uid = student.data().authUid || student.id;
      if (body.action === 'setBan') {
        if (typeof body.banned !== 'boolean') throw new HttpError(400, 'إعداد غير صالح.');
        return res.status(200).json(await setStudentBan(database, student.ref, uid, body.banned));
      }
      if (body.action === 'allowDesktop') {
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'إعداد غير صالح.');
        await setDesktopPermission(database, uid, body.enabled);
        return res.status(200).json({ ok: true });
      }
      await database.execute({ sql: 'DELETE FROM student_active_sessions WHERE student_uid = ?', args: [uid] });
    } else if (body.action === 'bind') {
      const direct = await identity.store.collection('students').doc(identity.uid).get();
      const results = direct.exists ? [direct] : (await identity.store.collection('students')
        .where('authUid', '==', identity.uid).limit(1).get()).docs;
      const profile = results[0]?.data();
      if (!profile || ['isBanned', 'blocked', 'isBlocked', 'disabled', 'isDisabled'].some((key) => profile[key]) || (profile.authUid && profile.authUid !== identity.uid)) {
        throw new HttpError(403, 'الحساب غير مؤهل.');
      }
      const legacy = [...new Set([profile.deviceId, ...(Array.isArray(profile.deviceIds) ? profile.deviceIds : [])].filter(Boolean))];
      const proof = deviceProof(req.headers);
      const platform = clientPlatform(req.headers);
      return res.status(200).json({ ok: true, ...await claimSession(database, identity.uid, proof, platform,
        { ...profile, id: results[0].id }, { legacyIds: legacy }) });
    } else if (['verify', 'logout'].includes(body.action)) {
      const session = await verifyLegacyMobileSession(database, identity.uid, req.headers, deviceProof(req.headers), {
        allowExpired: body.action === 'logout',
      });
      if (body.action === 'logout') await releaseSession(database, session);
    } else { throw new HttpError(400, 'طلب غير صالح.'); }
    return res.status(200).json({ ok: true });
  } catch (error) {
    if (error instanceof DeviceBindingError) {
      logDeviceSessionRejection(req, action, error.code, error.status);
      if (error.deviceReset) return res.status(401).json({ code: error.code, deviceReset: true,
        error: 'تم تسجيل خروجك بواسطة الإدارة. يمكنك تسجيل الدخول مرة أخرى من جهازك الجديد.' });
      return res.status(error.status).json({ code: error.code, error: deviceSessionMessage(error.code) });
    }
    if (error instanceof HttpError) {
      logDeviceSessionRejection(req, action, 'HTTP_REJECTED', error.status);
      return res.status(error.status).json({ error: error.message });
    }
    if (error instanceof SyntaxError) {
      logDeviceSessionRejection(req, action, 'INVALID_REQUEST', 400);
      return res.status(400).json({ error: 'طلب غير صالح.' });
    }
    logDeviceSessionRejection(req, action, 'SERVER_UNAVAILABLE', 503);
    return res.status(503).json({ error: 'تعذر التحقق من الجهاز. حاول مرة أخرى.' });
  }
}
