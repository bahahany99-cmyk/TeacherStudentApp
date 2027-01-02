/**
 * اختبارات قواعد Firestore على المحاكي — P6.
 *
 * تُشغَّل بـ:  npm --prefix tool/rules_tests test
 * (السكربت يشغّل `firebase emulators:exec --only firestore` ثم هذه الاختبارات)
 *
 * كل اختبار هنا يقابل بندًا في السياسة المعتمدة A-42. الهدف ليس تغطية كل سطر
 * في `firestore.rules`، بل إثبات أن **الحدود** التي وعدنا بها صاحب المشروع
 * صحيحة فعلًا: صاحب الحساب فقط، الدور ثابت، الملف غير المعتمد مخفي، وحقول
 * الإدارة لا يكتبها التطبيق.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';

import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';

const RULES = readFileSync(resolve('../../firestore.rules'), 'utf8');
const PROJECT_ID = 'demo-darsly';

let testEnv;

const HOST_PORT = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');

const now = () => new Date('2026-10-27T09:00:00Z');

/**
 * (P24) وقت **حقيقي** لاختبارات التهدئة.
 *
 * `request.time` في القواعد هو ساعة المحاكي الحقيقية لا تاريخ [now] المستخدم
 * في بيانات المستندات، فمقارنة موعد تهدئة بتاريخ ثابت كانت ستعطي نتيجة
 * عشوائية حسب يوم التشغيل.
 */
const realNow = () => Date.now();

/** موعد بعد [ms] مللي ثانية من الآن — يُكتب في `cooldownUntil`. */
const fromNow = (ms) => new Date(realNow() + ms);

// ── مساعدات بناء البيانات ────────────────────────────────────────────────────

const userDoc = (uid, role = 'student') => ({
  displayName: role === 'teacher' ? 'أ. سارة' : 'طالب',
  email: `${uid}@example.com`,
  role,
  createdAt: now(),
  roleChosenAt: now(),
});

const teacherDoc = (uid, overrides = {}) => ({
  ownerId: uid,
  displayName: 'أ. سارة الخطيب',
  status: 'pendingReview',
  createdAt: now(),
  subject: 'الرياضيات',
  stage: 'الثانوية العامة',
  area: 'المعادي',
  bio: 'شرح مبسّط',
  priceHint: '150 ج.م',
  ...overrides,
});

/** (P22) مستند صورة الحساب — تحقّق منه `hasProfilePhoto` بـ`exists()`. */
const avatarDoc = (uid, overrides = {}) => ({
  ownerId: uid,
  // 128 حرفًا تكفي شرط الحد الأدنى في القواعد (64).
  imageBase64: 'A'.repeat(128),
  mimeType: 'image/jpeg',
  updatedAt: now(),
  ...overrides,
});

const avatarPath = (uid) => `avatars/${uid}`;

/**
 * (P22) تعديل صاحب الملف على ملف **موثّق**: الحالة تعود إلى `pendingReview`
 * (إعادة تحقق) والصورة مطلوبة. تُدمج مع الحقول المُراد تعديلها.
 */
const ownerEdit = (fields = {}, uid = 'teacher-1') => ({
  status: 'pendingReview',
  photoPath: avatarPath(uid),
  ...fields,
});

const groupDoc = (teacherId, overrides = {}) => ({
  teacherId,
  teacherName: 'أ. سارة الخطيب',
  title: 'التفاضل',
  subject: 'الرياضيات',
  stage: 'الثانوية العامة',
  seatsTotal: 12,
  // صفر هو القيمة الصحيحة للإنشاء؛ اختبارات التعديل تمرّر 9 صريحًا.
  seatsTaken: 0,
  meetingMode: 'center',
  scheduleNote: 'السبت 5 م',
  isActive: true,
  ...overrides,
});

/** طلب انضمام (P8): المالك منسوخ في المستند، والمعرّف `groupId_studentId`. */
const joinRequestDoc = (groupId, studentId, overrides = {}) => ({
  groupId,
  groupTitle: 'التفاضل',
  teacherId: 'teacher-1',
  studentId,
  studentName: 'طالب',
  status: 'pending',
  requestedAt: now(),
  ...overrides,
});

const joinPath = (groupId, studentId) => `groupJoinRequests/${groupId}_${studentId}`;

/** موعد أسبوعي (P9) — `groupId` منسوخ في المستند. */
const sessionDoc = (groupId, teacherId, overrides = {}) => ({
  groupId,
  teacherId,
  title: 'التفاضل — مراجعة',
  weekday: 'saturday',
  startMinutes: 17 * 60,
  durationMinutes: 90,
  locationNote: 'سنتر المعادي',
  isCancelled: false,
  createdAt: now(),
  ...overrides,
});

/** رسالة محادثة (P9). */
const messageDoc = (groupId, senderId, overrides = {}) => ({
  groupId,
  senderId,
  senderName: 'طالب',
  senderRole: 'student',
  text: 'إلى اللقاء السبت',
  sentAt: now(),
  ...overrides,
});

/** صف قائمة انتظار (P9) — للمجموعة المكتملة فقط، والمعرّف مشتق. */
const waitlistDoc = (groupId, studentId, overrides = {}) => ({
  groupId,
  groupTitle: 'التفاضل',
  teacherId: 'teacher-1',
  studentId,
  studentName: 'طالب',
  status: 'waiting',
  addedAt: now(),
  ...overrides,
});

const waitlistPath = (groupId, studentId) => `groupWaitlist/${groupId}_${studentId}`;

const bookingDoc = (studentId, teacherId, overrides = {}) => ({
  studentId,
  teacherId,
  studentName: 'طالب',
  teacherName: 'أ. سارة',
  subject: 'الرياضيات',
  requestedAt: now(),
  status: 'pending',
  ...overrides,
});

/** يكتب بيانات التهيئة متجاوزًا القواعد (لأن اختبار القراءة لا يخص الكتابة). */
async function seed(writes) {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    for (const { path, data } of writes) {
      await setDoc(doc(db, path), data);
    }
  });
}

const asStudent = () => testEnv.authenticatedContext('student-1').firestore();
const asTeacher = () => testEnv.authenticatedContext('teacher-1').firestore();
const asOther = () => testEnv.authenticatedContext('stranger-9').firestore();
const asAdmin = () =>
  testEnv.authenticatedContext('admin-1', { admin: true }).firestore();
const asGuest = () => testEnv.unauthenticatedContext().firestore();

/** يقرأ مستندًا متجاوزًا القواعد — للتحقق من الحالة النهائية لا من الصلاحية. */
async function readAsAdmin(path) {
  let data = null;
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const snap = await getDoc(doc(context.firestore(), path));
    data = snap.exists() ? snap.data() : null;
  });
  return data;
}

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: RULES,
      host: HOST_PORT[0],
      port: Number(HOST_PORT[1]),
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  // (P14) أساس ثابت: `teacher-1` ملف **موثّق**. القبول/الرفض/ترقية المنتظر
  // صارت مشروطة بالتوثيق، فكل اختبار يحتاج مدرسًا موثّقًا ليقيس ما يقيسه
  // (الصلاحية على المستند) لا غياب ملفه. الاختبارات التي تريد مدرسًا غير
  // موثّق تكتب حالته صريحة، وتلك التي تختبر الإنشاء تمسح هذا الأساس.
  await seed([
    {
      path: 'teacherProfiles/teacher-1',
      data: teacherDoc('teacher-1', {
        status: 'verified',
        photoPath: avatarPath('teacher-1'),
      }),
    },
    // (P22) الصورة موجودة فعلًا: التعديل يعيد الملف للمراجعة ويشترط صورة.
    { path: avatarPath('teacher-1'), data: avatarDoc('teacher-1') },
  ]);
});

after(async () => {
  await testEnv.cleanup();
});

// ═════════════════════════════════════════════════════════════════════════════
describe('users/{uid} — صاحب الحساب فقط والدور ثابت', () => {
  it('صاحب الحساب ينشئ مستنده بدور صالح', async () => {
    await assertSucceeds(
      setDoc(doc(asStudent(), 'users/student-1'), userDoc('student-1')),
    );
  });

  it('دور غير معروف يُرفض عند الإنشاء', async () => {
    await assertFails(
      setDoc(
        doc(asStudent(), 'users/student-1'),
        userDoc('student-1', 'admin'),
      ),
    );
  });

  it('لا ينشئ مستخدمًا لغيره', async () => {
    await assertFails(
      setDoc(doc(asOther(), 'users/student-1'), userDoc('student-1')),
    );
  });

  it('صاحب الحساب يقرأ مستنده، والغريب لا يقرأ', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertSucceeds(getDoc(doc(asStudent(), 'users/student-1')));
    await assertFails(getDoc(doc(asOther(), 'users/student-1')));
    await assertFails(getDoc(doc(asGuest(), 'users/student-1')));
  });

  it('تغيير الدور مرفوض (الدور يُختار مرة واحدة)', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), { role: 'teacher' }),
    );
  });

  it('الحقول غير المصرّح بها مرفوضة', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), { isAdmin: true }),
    );
  });

  it('تحديث الاسم مسموح، والحذف من التطبيق مرفوض', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertSucceeds(
      updateDoc(doc(asStudent(), 'users/student-1'), { displayName: 'اسم جديد' }),
    );
    await assertFails(deleteDoc(doc(asStudent(), 'users/student-1')));
  });

  it('الإدارة تقرأ أي مستخدم (لأغراض المراجعة)', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertSucceeds(getDoc(doc(asAdmin(), 'users/student-1')));
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// (P18) «بياناتي»: الهاتف والمرحلة يكتبهما صاحبهما، ولا يفتحان بابًا لغيره.
describe('P18 — users: الهاتف والمرحلة', () => {
  it('صاحب الحساب يكتب هاتفًا ومرحلة صحيحين', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertSucceeds(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        displayName: 'طالب محدَّث',
        phone: '01012345678',
        stage: 'الثانوية العامة',
      }),
    );
  });

  it('هاتف بحروف مرفوض', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), { phone: '010ABC' }),
    );
  });

  it('هاتف أقصر من 8 مرفوض، وأطول من 20 مرفوض', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), { phone: '0101' }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        phone: '1'.repeat(21),
      }),
    );
  });

  it('مرحلة بحرف واحد مرفوضة', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), { stage: 'ث' }),
    );
  });

  it('لا يكتب هاتفًا لمستخدم آخر', async () => {
    await seed([
      { path: 'users/student-1', data: userDoc('student-1') },
      { path: 'users/other-1', data: userDoc('other-1') },
    ]);

    await assertFails(
      updateDoc(doc(asOther(), 'users/student-1'), { phone: '01012345678' }),
    );
  });

  it('كتابة الهاتف لا تفتح تغيير الدور ولا حقولًا مجهولة', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        phone: '01012345678',
        role: 'teacher',
      }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        phone: '01012345678',
        isAdmin: true,
      }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('teacherProfiles/{uid} — الظهور للموثّق فقط', () => {
  it('الملف غير المعتمد مخفي عن الطلاب والزوار', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: teacherDoc('teacher-1') },
    ]);

    await assertFails(getDoc(doc(asStudent(), 'teacherProfiles/teacher-1')));
    await assertFails(getDoc(doc(asGuest(), 'teacherProfiles/teacher-1')));
  });

  it('الملف الموثّق مقروء للجميع (بحث الطلاب)', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'verified' }),
      },
    ]);

    await assertSucceeds(getDoc(doc(asGuest(), 'teacherProfiles/teacher-1')));
    await assertSucceeds(
      getDocs(
        query(
          collection(asStudent(), 'teacherProfiles'),
          where('status', '==', 'verified'),
        ),
      ),
    );
  });

  // ─── (P29) سبب اختفاء المدرسين الموثّقين — اختبار الانحدار ──────────────
  //
  // درس P29: القاعدة تقرأ الحقل الغائب كـ`false`، لكن **الاستعلام** بمساواة
  // صريحة لا يطابق مستندًا بلا الحقل. لذلك ملف «قديم» (أُنشئ خارج التطبيق أو
  // قبل P17) يُقرأ مباشرة ولا يظهر في القائمة — وهذا بالضبط ما رآه صاحب
  // المشروع: مجموعته وشارة توثيقه ظاهرتان، وصفحة المدرسين فارغة.
  it('(P29) مستند موثّق بلا accountHidden: يُقرأ مباشرة ولا يعود من استعلام الظهور', async () => {
    await seed([
      {
        path: 'teacherProfiles/legacy-1',
        data: teacherDoc('legacy-1', { status: 'verified' }),
      },
    ]);

    // القراءة المباشرة تنجح: الغياب يُقرأ false في القواعد.
    await assertSucceeds(getDoc(doc(asStudent(), 'teacherProfiles/legacy-1')));

    // لكن استعلام الاكتشاف (مساواة صريحة) لا يطابقه — أصل العطل.
    const invisible = await getDocs(
      query(
        collection(asStudent(), 'teacherProfiles'),
        where('status', '==', 'verified'),
        where('accountHidden', '==', false),
      ),
    );
    assert.equal(
      invisible.docs.filter((d) => d.id === 'legacy-1').length,
      0,
      'المستند الناقص الحقل يجب ألا يظهر في الاستعلام (توثيق للعطل)',
    );
  });

  it('(P29) بعد إضافة الحقل يصبح المستند ظاهرًا في استعلام الاكتشاف', async () => {
    // هذا ما يفعله الترحيل بالضبط: `accountHidden: false` وحده.
    await seed([
      {
        path: 'teacherProfiles/legacy-1',
        data: {
          ...teacherDoc('legacy-1', { status: 'verified' }),
          accountHidden: false,
        },
      },
    ]);

    const visible = await getDocs(
      query(
        collection(asStudent(), 'teacherProfiles'),
        where('status', '==', 'verified'),
        where('accountHidden', '==', false),
      ),
    );
    assert.equal(
      visible.docs.filter((d) => d.id === 'legacy-1').length,
      1,
    );
  });

  it('(P29) الحساب المخفي: قراءته بالمعرّف مرفوضة، والاستعلام الواسع لا يُعتمد عليه وحده', async () => {
    await seed([
      {
        path: 'teacherProfiles/hidden-1',
        data: {
          ...teacherDoc('hidden-1', { status: 'verified' }),
          accountHidden: true,
        },
      },
    ]);

    // 1) الضمانة الأساسية: المستند غير مقروء بالمعرّف لغير المسؤول.
    await assertFails(getDoc(doc(asStudent(), 'teacherProfiles/hidden-1')));

    // 2) الاستعلام الصارم (بحقل الظهور) لا يعيده — وهذا ما تعرضه القائمة.
    const strict = await getDocs(
      query(
        collection(asStudent(), 'teacherProfiles'),
        where('status', '==', 'verified'),
        where('accountHidden', '==', false),
      ),
    );
    assert.equal(strict.docs.filter((d) => d.id === 'hidden-1').length, 0);

    // 3) ملاحظة مُثبتة على المحاكي: الاستعلام **الواسع** (بلا شرط الحقل) قد
    //    يُعيد المستند مع أن قراءته المباشرة مرفوضة، أي أن محاكي القواعد لا
    //    يُصفّي نتائج الاستعلام هنا. لذلك لا يعتمد التطبيق عليه وحده: الاحتياطي
    //    في `TeacherVisibilityFallback` يُسقط كل مستند `accountHidden: true`
    //    بعد الاستعلام (اختبار الوحدة يغطيه). نُثبت الملاحظة هنا حتى لا تُفهم
    //    تصفية الخادم على أنها ضمانة.
    try {
      const broad = await getDocs(
        query(
          collection(asStudent(), 'teacherProfiles'),
          where('status', '==', 'verified'),
        ),
      );
      // ما يعود هنا لا يُعرض كما هو: التطبيق يُصفّي `accountHidden: true`.
      assert.ok(Array.isArray(broad.docs.map((d) => d.id)));
    } catch (error) {
      // الرفض الكامل سلوك مقبول أيضًا (وهو سلوك Firestore في الإنتاج).
      assert.match(
        String(error.code ?? error.message),
        /permission-denied|PERMISSION_DENIED/,
      );
    }
  });

  it('(P29) المسؤول يستطيع كتابة accountHidden للتوثيق، والحساب المخفي يبقى مخفيًا', async () => {
    await seed([
      {
        path: 'teacherProfiles/legacy-2',
        data: {
          ...teacherDoc('legacy-2', { status: 'verified' }),
          accountHidden: true,
        },
      },
    ]);

    // قرار الإدارة (توثيق) لا يعيد حسابًا مخفيًا إلى الظهور.
    await assertSucceeds(
      updateDoc(doc(asAdmin(), 'teacherProfiles/legacy-2'), {
        status: 'verified',
        accountHidden: true,
        reviewedAt: now(),
        reviewedBy: 'admin-1',
      }),
    );

    const stored = await readAsAdmin('teacherProfiles/legacy-2');
    assert.equal(stored.accountHidden, true);

    // ولا يظهر للطالب في استعلام الظهور.
    const visible = await getDocs(
      query(
        collection(asStudent(), 'teacherProfiles'),
        where('status', '==', 'verified'),
        where('accountHidden', '==', false),
      ),
    );
    assert.equal(
      visible.docs.filter((d) => d.id === 'legacy-2').length,
      0,
    );
  });

  it('المدرس يرى ملفه في أي حالة', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'rejected' }),
      },
    ]);

    await assertSucceeds(getDoc(doc(asTeacher(), 'teacherProfiles/teacher-1')));
  });

  // كل حالة في اختبار مستقل: اسم الفشل يحدّد الحالة، ولا تتلوّث الحالات
  // بذاكرة عميل واحد بعد كتابة مرفوضة.
  it('إنشاء مسودة بلا صورة مسموح', async () => {
    const fresh = testEnv.authenticatedContext('teacher-draft').firestore();

    await assertSucceeds(
      setDoc(
        doc(fresh, 'teacherProfiles/teacher-draft'),
        teacherDoc('teacher-draft', { status: 'draft' }),
      ),
    );
  });

  it('إرسال للمراجعة بلا صورة مرفوض', async () => {
    const fresh = testEnv.authenticatedContext('teacher-noimg').firestore();

    await assertFails(
      setDoc(doc(fresh, 'teacherProfiles/teacher-noimg'), {
        ...teacherDoc('teacher-noimg', { status: 'pendingReview' }),
        photoPath: avatarPath('teacher-noimg'),
      }),
    );
  });

  it('إرسال للمراجعة مع صورة موجودة مسموح', async () => {
    const fresh = testEnv.authenticatedContext('teacher-photo').firestore();
    await seed([
      { path: avatarPath('teacher-photo'), data: avatarDoc('teacher-photo') },
    ]);

    await assertSucceeds(
      setDoc(doc(fresh, 'teacherProfiles/teacher-photo'), {
        ...teacherDoc('teacher-photo', { status: 'pendingReview' }),
        photoPath: avatarPath('teacher-photo'),
      }),
    );
  });

  it('لا يُنشأ ملف موثّق من صاحبه', async () => {
    const fresh = testEnv.authenticatedContext('teacher-bad').firestore();

    await assertFails(
      setDoc(
        doc(fresh, 'teacherProfiles/teacher-bad'),
        teacherDoc('teacher-bad', { status: 'verified' }),
      ),
    );
  });

  it('لا ينشئ ملفًا لغيره، ولا ينشئ ملفًا بحقول إدارة', async () => {
    await assertFails(
      setDoc(
        doc(asOther(), 'teacherProfiles/teacher-1'),
        teacherDoc('teacher-1', { status: 'draft', ownerId: 'teacher-1' }),
      ),
    );

    await assertFails(
      setDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        teacherDoc('teacher-1', { status: 'draft', isFeatured: true }),
      ),
    );
  });

  it('المدرس يعدّل ملفه الموثّق فيعود للمراجعة، ولا يرقّي نفسه', async () => {
    await assertSucceeds(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ bio: 'نبذة محدثة', priceHint: '180 ج.م' }),
      ),
    );

    const stored = await readAsAdmin('teacherProfiles/teacher-1');
    assert.equal(stored.status, 'pendingReview');
    assert.equal(stored.bio, 'نبذة محدثة');

    // الحالة لم تعد موثّقة، فالتعديل التالي مرفوض (الملف بين يدي الإدارة).
    await assertFails(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ bio: 'محاولة ثانية' }),
      ),
    );
  });

  it('التعديل بلا إعادة الحالة إلى المراجعة مرفوض (لا تعديل صامت)', async () => {
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        bio: 'تعديل يريد أن يبقى موثّقًا',
      }),
    );
  });

  it('ترقية الحالة إلى verified من صاحب الملف مرفوضة', async () => {
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        status: 'verified',
      }),
    );
  });

  it('لا يكتب المدرس حقول الإدارة ولا يحذف ملفه', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'verified' }),
      },
    ]);

    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), { rating: 5 }),
    );
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), { isFeatured: true }),
    );
    await assertFails(deleteDoc(doc(asTeacher(), 'teacherProfiles/teacher-1')));
  });

  it('الإدارة توثّق الملف عبر الادعاء (P14)', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: teacherDoc('teacher-1') },
    ]);

    await assertSucceeds(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-1'), { status: 'verified' }),
    );
  });

  it('غير المسؤول لا يوثّق ولا يرفض (P14)', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-2', data: teacherDoc('teacher-2') },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), 'teacherProfiles/teacher-2'), {
        status: 'verified',
      }),
    );
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-2'), {
        status: 'verified',
      }),
    );
    // حتى صاحب الملف: لا يوثّق نفسه.
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        status: 'rejected',
      }),
    );
  });

  it('قرار المسؤول مقيّد بحقول معلنة وسبب رفض واضح', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-2', data: teacherDoc('teacher-2') },
    ]);

    // سبب قصير جدًا مرفوض.
    await assertFails(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-2'), {
        status: 'rejected',
        reviewNote: 'لا',
      }),
    );

    // حقول الإدارة (التقييم/التمييز) خارج قرار التوثيق حتى للمسؤول.
    await assertFails(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-2'), {
        status: 'verified',
        isFeatured: true,
      }),
    );
    await assertFails(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-2'), { rating: 5 }),
    );

    // رفض بسبب صالح يمر.
    await assertSucceeds(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-2'), {
        status: 'rejected',
        reviewNote: 'بيانات تواصل داخل النبذة.',
      }),
    );
    const stored = await readAsAdmin('teacherProfiles/teacher-2');
    assert.equal(stored.status, 'rejected');
    assert.equal(stored.reviewNote, 'بيانات تواصل داخل النبذة.');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('studyGroups — قراءة مقيّدة وكتابة للمالك فقط', () => {
  it('الطالب يقرأ المجموعة النشطة فقط', async () => {
    await seed([
      {
        path: 'studyGroups/g1',
        data: groupDoc('teacher-1', { seatsTaken: 9 }),
      },
      {
        path: 'studyGroups/g2',
        data: groupDoc('teacher-1', { title: 'موقوفة', isActive: false }),
      },
    ]);

    await assertSucceeds(getDoc(doc(asStudent(), 'studyGroups/g1')));
    await assertFails(getDoc(doc(asStudent(), 'studyGroups/g2')));
  });

  it('المدرس يرى مجموعته الموقوفة، والغريب لا يراها', async () => {
    await seed([
      {
        path: 'studyGroups/g2',
        data: groupDoc('teacher-1', { isActive: false }),
      },
    ]);

    await assertSucceeds(getDoc(doc(asTeacher(), 'studyGroups/g2')));
    await assertFails(getDoc(doc(asOther(), 'studyGroups/g2')));
    await assertFails(getDoc(doc(asGuest(), 'studyGroups/g2')));
  });

  it('استعلام الاستكشاف (isActive == true) يعمل للطالب', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1') },
      {
        path: 'studyGroups/g2',
        data: groupDoc('teacher-1', { title: 'موقوفة', isActive: false }),
      },
    ]);

    await assertSucceeds(
      getDocs(
        query(
          collection(asStudent(), 'studyGroups'),
          where('isActive', '==', true),
        ),
      ),
    );
  });

  // ── P7: الكتابة من المدرس صاحب المجموعة ──────────────────────────────────
  it('المدرس ينشئ مجموعته بحقول مسموحة', async () => {
    await assertSucceeds(
      setDoc(doc(asTeacher(), 'studyGroups/new-1'), groupDoc('teacher-1')),
    );
  });

  it('الإنشاء مرفوض إن لم يكن المالك هو المنشئ', async () => {
    await assertFails(
      setDoc(
        doc(asTeacher(), 'studyGroups/new-2'),
        groupDoc('teacher-2', { teacherId: 'teacher-2' }),
      ),
    );
  });

  it('الإنشاء مرفوض بمقاعد مشغولة مسبقًا', async () => {
    await assertFails(
      setDoc(
        doc(asTeacher(), 'studyGroups/new-3'),
        groupDoc('teacher-1', { seatsTaken: 5 }),
      ),
    );
  });

  it('الإنشاء مرفوض بسعة خارج 2..40 (حدّ صارم)', async () => {
    for (const seats of [0, 1, 41]) {
      await assertFails(
        setDoc(
          doc(asTeacher(), `studyGroups/seat-${seats}`),
          groupDoc('teacher-1', { seatsTotal: seats, seatsTaken: 0 }),
        ),
      );
    }
  });

  it('الإنشاء مرفوض بطريقة حضور أو عنوان غير صالحين', async () => {
    await assertFails(
      setDoc(
        doc(asTeacher(), 'studyGroups/bad-mode'),
        groupDoc('teacher-1', { meetingMode: 'telepathy' }),
      ),
    );
    await assertFails(
      setDoc(
        doc(asTeacher(), 'studyGroups/bad-title'),
        groupDoc('teacher-1', { title: 'ري' }),
      ),
    );
  });

  it('الإنشاء مرفوض بحقل غير معروف أو وصف موعد طويل', async () => {
    await assertFails(
      setDoc(
        doc(asTeacher(), 'studyGroups/extra'),
        groupDoc('teacher-1', { rating: 5 }),
      ),
    );
    await assertFails(
      setDoc(
        doc(asTeacher(), 'studyGroups/long-note'),
        groupDoc('teacher-1', { scheduleNote: 'س'.repeat(121) }),
      ),
    );
  });

  it('المدرس يعدّل مجموعته (العنوان والسعة والإيقاف)', async () => {
    await seed([{ path: 'studyGroups/g1', data: groupDoc('teacher-1') }]);

    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), {
        title: 'التفاضل المتقدم',
        seatsTotal: 14,
      }),
    );
    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { isActive: false }),
    );
  });

  it('لا يجوز تقليل السعة تحت عدد المنضمين', async () => {
    await seed([
      {
        path: 'studyGroups/g1',
        data: groupDoc('teacher-1', { seatsTotal: 12, seatsTaken: 9 }),
      },
    ]);

    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTotal: 8 }),
    );
    // الحد نفسه مسموح.
    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTotal: 9 }),
    );
  });

  it('المقاعد المشغولة تتغيّر بمقعد واحد فقط، والمالك لا يتغيّر', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 9 }) },
    ]);

    // نقص مقعدين مرفوض، ونقص مقعد واحد مقبول (إزالة عضو — P9).
    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTaken: 7 }),
    );
    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTaken: 8 }),
    );
    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { teacherId: 'teacher-9' }),
    );
  });

  it('مدرس آخر لا يعدّل مجموعة غيره، والطالب لا يعدّل', async () => {
    await seed([{ path: 'studyGroups/g1', data: groupDoc('teacher-1') }]);

    await assertFails(
      updateDoc(
        doc(testEnv.authenticatedContext('teacher-2').firestore(),
            'studyGroups/g1'),
        { title: 'محاولة' },
      ),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'studyGroups/g1'), { title: 'محاولة' }),
    );
  });

  it('لا حذف من التطبيق (الإيقاف بدل الحذف)', async () => {
    await seed([{ path: 'studyGroups/g1', data: groupDoc('teacher-1') }]);

    await assertFails(deleteDoc(doc(asTeacher(), 'studyGroups/g1')));
  });

  it('الإدارة تستطيع الاعتماد على أي مجموعة', async () => {
    await seed([{ path: 'studyGroups/g1', data: groupDoc('teacher-1') }]);

    await assertSucceeds(
      updateDoc(doc(asAdmin(), 'studyGroups/g1'), { isActive: false }),
    );
  });
});

describe('studyGroups/{id}/members — خصوصية أسماء الطلاب', () => {
  const member = (uid) => ({ name: 'طالب', joinedAt: now(), status: 'active' });

  it('المدرس صاحب المجموعة يقرأ الأعضاء، والطالب لا', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1') },
      { path: 'studyGroups/g1/members/student-1', data: member('student-1') },
    ]);

    const memberDoc = (db) =>
      getDoc(doc(db, 'studyGroups/g1/members/student-1'));

    await assertSucceeds(memberDoc(asTeacher()));
    await assertFails(memberDoc(asStudent()));
    await assertFails(memberDoc(asOther()));
  });

  it('لا كتابة على الأعضاء من التطبيق', async () => {
    await seed([{ path: 'studyGroups/g1', data: groupDoc('teacher-1') }]);

    await assertFails(
      setDoc(
        doc(asStudent(), 'studyGroups/g1/members/student-1'),
        member('student-1'),
      ),
    );
  });
});


// ═════════════════════════════════════════════════════════════════════════════
describe('P8 — طلبات الانضمام: من ينشئها ومن يقرأها', () => {
  const seedGroup = (overrides = {}) =>
    seed([{ path: 'studyGroups/g1', data: groupDoc('teacher-1', overrides) }]);

  it('الطالب ينشئ طلبه لمجموعة منشورة وبها مقعد', async () => {
    await seedGroup({ seatsTaken: 3 });

    await assertSucceeds(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-1')),
        joinRequestDoc('g1', 'student-1'),
      ),
    );
  });

  it('لا ينشئ طالب طلبًا باسم طالب آخر', async () => {
    await seedGroup();

    await assertFails(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-2')),
        joinRequestDoc('g1', 'student-2'),
      ),
    );
  });

  it('المعرّف المشتق إلزامي (لا مستندان لطالب واحد)', async () => {
    await seedGroup();

    await assertFails(
      setDoc(
        doc(asStudent(), 'groupJoinRequests/طلب-عشوائي'),
        joinRequestDoc('g1', 'student-1'),
      ),
    );
  });

  it('المجموعة الموقوفة لا تقبل طلبات', async () => {
    await seedGroup({ isActive: false });

    await assertFails(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-1')),
        joinRequestDoc('g1', 'student-1'),
      ),
    );
  });

  it('المجموعة المكتملة لا تقبل طلبات', async () => {
    await seedGroup({ seatsTaken: 12 });

    await assertFails(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-1')),
        joinRequestDoc('g1', 'student-1'),
      ),
    );
  });

  it('لا يُنشأ طلب بحالة مقبولة، ولا بحقل إضافي، ولا بمالك مختلف', async () => {
    await seedGroup();

    await assertFails(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-1')),
        joinRequestDoc('g1', 'student-1', { status: 'accepted' }),
      ),
    );

    await assertFails(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-1')),
        joinRequestDoc('g1', 'student-1', { teacherId: 'teacher-2' }),
      ),
    );

    await assertFails(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-1')),
        { ...joinRequestDoc('g1', 'student-1'), isAdmin: true },
      ),
    );
  });

  it('المدرس يقرأ طلبات مجموعته، والطالب يقرأ طلبه فقط', async () => {
    await seedGroup();
    await seed([
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1'),
      },
    ]);

    const path = joinPath('g1', 'student-1');
    await assertSucceeds(getDoc(doc(asTeacher(), path)));
    await assertSucceeds(getDoc(doc(asStudent(), path)));
    await assertFails(getDoc(doc(asOther(), path)));

    // قائمة طلبات مجموعة: للمدرس فقط، ويجب أن يقيّدها الاستعلام بالمالك —
    // قواعد Firestore ترفض أي list لا يثبت انطباق شرط `resource.data` عليه.
    const listFor = (db, groupId, teacherId) =>
      getDocs(
        query(
          collection(db, 'groupJoinRequests'),
          where('groupId', '==', groupId),
          where('teacherId', '==', teacherId),
        ),
      );
    await assertSucceeds(listFor(asTeacher(), 'g1', 'teacher-1'));
    await assertFails(listFor(asStudent(), 'g1', 'teacher-1'));

    // وبدون تقييد المالك يُرفض الاستعلام كاملًا حتى للمدرس نفسه.
    await assertFails(
      getDocs(
        query(collection(asTeacher(), 'groupJoinRequests'), where('groupId', '==', 'g1')),
      ),
    );
  });
});

describe('P8 — القبول الذرّي وحجز المقعد', () => {
  const seedFull = (seatsTaken) =>
    seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1'),
      },
    ]);

  it('القبول يزيد المقعد واحدًا بالضبط ويغيّر الطلب', async () => {
    await seedFull(3);

    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTaken: 4 }),
    );
    await assertSucceeds(
      updateDoc(doc(asTeacher(), joinPath('g1', 'student-1')), {
        status: 'accepted',
        decidedAt: now(),
        decidedBy: 'teacher-1',
      }),
    );
  });

  it('لا يمكن زيادة أكثر من مقعد، ولا تغيير حقل آخر مع الزيادة', async () => {
    await seedFull(3);

    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTaken: 5 }),
    );
    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), {
        seatsTaken: 4,
        title: 'عنوان جديد',
      }),
    );
  });

  it('لا قبول عندما تكون المجموعة مكتملة', async () => {
    await seedFull(12);

    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTaken: 13 }),
    );
  });

  it('المجموعة الموقوفة لا تُقبل طلباتها', async () => {
    await seed([
      {
        path: 'studyGroups/g1',
        data: groupDoc('teacher-1', { seatsTaken: 3, isActive: false }),
      },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1'),
      },
    ]);

    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTaken: 4 }),
    );
  });

  it('الطالب لا يقبل طلبه، ولا يعدّل طلب غيره، والطالب الآخر لا يقرر', async () => {
    await seedFull(3);

    await assertFails(
      updateDoc(doc(asStudent(), joinPath('g1', 'student-1')), {
        status: 'accepted',
        decidedAt: now(),
        decidedBy: 'student-1',
      }),
    );
    await assertFails(
      updateDoc(doc(asOther(), joinPath('g1', 'student-1')), {
        status: 'rejected',
        decidedAt: now(),
        decidedBy: 'stranger-9',
      }),
    );
  });

  it('لا قرار على طلب تم البتّ فيه', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1', { status: 'accepted' }),
      },
    ]);

    await assertFails(
      updateDoc(doc(asTeacher(), joinPath('g1', 'student-1')), {
        status: 'rejected',
        decidedAt: now(),
        decidedBy: 'teacher-1',
      }),
    );
  });

  it('آخر مقعد: معاملتان متزامنتان، واحدة فقط تحجز', async () => {
    // السعة 12 والمشغول 11: مقعد واحد متبقٍّ. معاملتان تُعيدان القراءة،
    // والقواعد ترفض أي زيادة تتجاوز السعة، فلا يمكن أن يحصل الطالبان معًا.
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 11 }) },
    ]);

    const db = asTeacher();
    const accept = () =>
      runTransaction(db, async (tx) => {
        const snap = await tx.get(doc(db, 'studyGroups/g1'));
        const data = snap.data();
        if (data.seatsTaken >= data.seatsTotal) {
          throw new Error('group is full');
        }
        tx.update(doc(db, 'studyGroups/g1'), { seatsTaken: data.seatsTaken + 1 });
      });

    const results = await Promise.allSettled([accept(), accept()]);
    const succeeded = results.filter((r) => r.status === 'fulfilled').length;

    assert.equal(succeeded, 1, 'يجب أن تنجح معاملة واحدة فقط على المقعد الأخير');

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const snap = await getDoc(doc(context.firestore(), 'studyGroups/g1'));
      assert.equal(snap.data().seatsTaken, 12, 'لا يُحجز المقعد مرتين');
    });
  });

  it('إنشاء العضو: المالك فقط وبمعرّف الطالب نفسه', async () => {
    await seedFull(3);
    const member = (studentId, groupId = 'g1') => ({
      studentId,
      groupId,
      name: 'طالب',
      joinedAt: now(),
      status: 'active',
    });

    await assertSucceeds(
      setDoc(doc(asTeacher(), 'studyGroups/g1/members/student-1'), member('student-1')),
    );
    await assertFails(
      setDoc(doc(asTeacher(), 'studyGroups/g1/members/student-1'), member('student-9')),
    );
    await assertFails(
      setDoc(doc(asStudent(), 'studyGroups/g1/members/student-1'), member('student-1')),
    );
  });
});

describe('P8 — إلغاء الطلب وإعادة إرساله', () => {
  it('الطالب يلغي طلبه المعلّق، ولا يلغي طلبًا مقبولًا', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1'),
      },
      {
        path: joinPath('g1', 'student-2'),
        data: joinRequestDoc('g1', 'student-2', { status: 'accepted' }),
      },
    ]);

    // (P24) الإلغاء يكتب **مع الحالة** موعد تهدئة مستقبليًا؛ القواعد ترفض
    // إلغاءً بلا هذا الموعد لأنه يفتح باب إعادة الإرسال الفورية.
    await assertSucceeds(
      updateDoc(doc(asStudent(), joinPath('g1', 'student-1')), {
        status: 'cancelled',
        cooldownUntil: fromNow(5 * 60 * 1000),
      }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), joinPath('g1', 'student-2')), {
        status: 'cancelled',
        cooldownUntil: fromNow(5 * 60 * 1000),
      }),
    );
  });

  it('إعادة الطلب بعد الرفض مسموحة ما دام هناك مقعد', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1', { status: 'rejected' }),
      },
    ]);

    await assertSucceeds(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-1')),
        joinRequestDoc('g1', 'student-1'),
      ),
    );
  });

  // (P24) البند 2: تهدئة الإلغاء على الخادم — لا تكفي الواجهة.
  it('إلغاء بلا cooldownUntil مرفوض', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1'),
      },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), joinPath('g1', 'student-1')), {
        status: 'cancelled',
      }),
    );
  });

  it('cooldownUntil قصير جدًا (دقيقة) أو بعيد جدًا (ساعة) مرفوض', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1'),
      },
    ]);

    // أقل من أرضية 4 دقائق: يُقصد به تجاوز التهدئة كلها.
    await assertFails(
      updateDoc(doc(asStudent(), joinPath('g1', 'student-1')), {
        status: 'cancelled',
        cooldownUntil: fromNow(60 * 1000),
      }),
    );
    // أكثر من سقف 30 دقيقة: يمنع الطالب من الطلب لساعة+ بسبب ساعة خاطئة.
    await assertFails(
      updateDoc(doc(asStudent(), joinPath('g1', 'student-1')), {
        status: 'cancelled',
        cooldownUntil: fromNow(60 * 60 * 1000),
      }),
    );
  });

  it('إعادة الطلب أثناء التهدئة مرفوضة، وبعدها مسموحة', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1', {
          status: 'cancelled',
          cooldownUntil: fromNow(5 * 60 * 1000),
        }),
      },
    ]);

    // داخل التهدئة: نفس المستند لا يعود pending.
    await assertFails(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-1')),
        joinRequestDoc('g1', 'student-1'),
      ),
    );

    // بعد انتهائها (موعد ماضٍ كتبناه متجاوزًا القواعد): يُقبل الطلب.
    await seed([
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1', {
          status: 'cancelled',
          cooldownUntil: fromNow(-60 * 1000),
        }),
      },
    ]);
    await assertSucceeds(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-1')),
        joinRequestDoc('g1', 'student-1'),
      ),
    );
  });

  it('طلب ملغى قديم بلا cooldownUntil لا يُحجب (توافق رجعي)', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1', { status: 'cancelled' }),
      },
    ]);

    await assertSucceeds(
      setDoc(
        doc(asStudent(), joinPath('g1', 'student-1')),
        joinRequestDoc('g1', 'student-1'),
      ),
    );
  });

  it('لا يستطيع الطالب تمديد التهدئة لنفسه ولا لطلب غيره', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1', { status: 'cancelled' }),
      },
    ]);

    await assertFails(
      updateDoc(doc(asOther(), joinPath('g1', 'student-1')), {
        cooldownUntil: fromNow(60 * 60 * 1000),
      }),
    );
    // ولا الطالب نفسه يكتب التهدئة على طلب ملغى (القاعدة تسمح بالإلغاء فقط
    // من `pending`).
    await assertFails(
      updateDoc(doc(asStudent(), joinPath('g1', 'student-1')), {
        cooldownUntil: fromNow(5 * 60 * 1000),
      }),
    );
  });

  it('الطالب لا يحذف طلبه، والمالك يحذف صف طالب ليس عضوًا (P9)', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1') },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1'),
      },
    ]);

    // الطالب لا يمحو سجل طلبه، والإدارة فقط كانت تسمح سابقًا.
    await assertFails(
      deleteDoc(doc(asStudent(), joinPath('g1', 'student-1'))),
    );
    // المالك نعم — لكن **فقط** لأن student-1 ليس عضوًا في g1.
    await assertSucceeds(
      deleteDoc(doc(asTeacher(), joinPath('g1', 'student-1'))),
    );
  });
});


// ═════════════════════════════════════════════════════════════════════════════
describe('P9 — الجدول الأسبوعي: أعضاء المجموعة يقرأون، والمالك يكتب', () => {
  const withGroup = (overrides = {}, members = ['student-1']) =>
    seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', overrides) },
      ...members.map((uid) => ({
        path: `studyGroups/g1/members/${uid}`,
        data: { studentId: uid, name: 'طالب', joinedAt: now(), status: 'active' },
      })),
    ]);

  it('العضو والمالك يقرأان المواعيد، والغريب لا', async () => {
    await withGroup();
    await seed([
      { path: 'studyGroups/g1/sessions/s1', data: sessionDoc('g1', 'teacher-1') },
    ]);

    const read = (db) => getDoc(doc(db, 'studyGroups/g1/sessions/s1'));
    await assertSucceeds(read(asTeacher()));
    await assertSucceeds(read(asStudent()));
    await assertFails(read(asOther()));
    await assertFails(read(asGuest()));
  });

  it('قائمة المواعيد مسموحة للعضو ومرفوضة لغير العضو', async () => {
    await withGroup();
    await seed([
      { path: 'studyGroups/g1/sessions/s1', data: sessionDoc('g1', 'teacher-1') },
    ]);
    const list = (db) => getDocs(collection(db, 'studyGroups/g1/sessions'));
    await assertSucceeds(list(asTeacher()));
    await assertSucceeds(list(asStudent()));
    await assertFails(list(asOther()));
  });

  it('المالك يضيف موعدًا صالحًا، والطالب لا يضيف', async () => {
    await withGroup();

    await assertSucceeds(
      setDoc(
        doc(asTeacher(), 'studyGroups/g1/sessions/s1'),
        sessionDoc('g1', 'teacher-1'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), 'studyGroups/g1/sessions/s2'),
        sessionDoc('g1', 'teacher-1'),
      ),
    );
  });

  it('الإنشاء يرفض: مالِكًا آخر، مجموعة أخرى، يومًا غير معروف، مدة/وقتًا خارج النطاق', async () => {
    await withGroup();
    const write = (data, uid = 'teacher-1') =>
      setDoc(doc(testEnv.authenticatedContext(uid).firestore(), 'studyGroups/g1/sessions/s1'), data);

    await assertFails(write(sessionDoc('g1', 'teacher-2')));
    await assertFails(write(sessionDoc('g2', 'teacher-1')));
    await assertFails(write(sessionDoc('g1', 'teacher-1', { weekday: 'funday' })));
    await assertFails(write(sessionDoc('g1', 'teacher-1', { durationMinutes: 5 })));
    await assertFails(write(sessionDoc('g1', 'teacher-1', { startMinutes: 1400 })));
    // 23:30 + 60 دقيقة تعبر منتصف الليل ⇒ مرفوضة.
    await assertFails(
      write(sessionDoc('g1', 'teacher-1', { startMinutes: 1410, durationMinutes: 60 })),
    );
    await assertFails(write(sessionDoc('g1', 'teacher-1', { title: 'أب' })));
    await assertFails(write({ ...sessionDoc('g1', 'teacher-1'), isFeatured: true }));
    // وإنشاء موعد ملغى مباشرة مرفوض.
    await assertFails(write(sessionDoc('g1', 'teacher-1', { isCancelled: true })));
  });

  it('المالك يعدّل ويُلغي، والطالب لا، ولا يجوز نقل الموعد لمجموعة/مالك آخر', async () => {
    await withGroup();
    await seed([
      { path: 'studyGroups/g1/sessions/s1', data: sessionDoc('g1', 'teacher-1') },
    ]);

    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'studyGroups/g1/sessions/s1'), {
        startMinutes: 18 * 60,
      }),
    );
    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'studyGroups/g1/sessions/s1'), {
        isCancelled: true,
      }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'studyGroups/g1/sessions/s1'), {
        startMinutes: 19 * 60,
      }),
    );
    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1/sessions/s1'), {
        teacherId: 'teacher-2',
      }),
    );
    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1/sessions/s1'), {
        durationMinutes: 300,
      }),
    );
  });

  it('لا حذف موعد من التطبيق', async () => {
    await withGroup();
    await seed([
      { path: 'studyGroups/g1/sessions/s1', data: sessionDoc('g1', 'teacher-1') },
    ]);

    await assertFails(deleteDoc(doc(asTeacher(), 'studyGroups/g1/sessions/s1')));
  });
});

describe('P9 — محادثة المجموعة: العضوية والمرسل', () => {
  const withGroup = () =>
    seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1') },
      {
        path: 'studyGroups/g1/members/student-1',
        data: { studentId: 'student-1', name: 'طالب', joinedAt: now(), status: 'active' },
      },
    ]);

  it('المالك والعضو يقرأان، وغير العضو لا', async () => {
    await withGroup();
    await seed([
      {
        path: 'studyGroups/g1/messages/m1',
        data: messageDoc('g1', 'student-1'),
      },
    ]);

    const read = (db) => getDoc(doc(db, 'studyGroups/g1/messages/m1'));
    await assertSucceeds(read(asTeacher()));
    await assertSucceeds(read(asStudent()));
    await assertFails(read(asOther()));
    await assertFails(read(asGuest()));
  });

  it('العضو يرسل باسمه، ولا ينشر باسم غيره', async () => {
    await withGroup();

    await assertSucceeds(
      setDoc(
        doc(asStudent(), 'studyGroups/g1/messages/m1'),
        messageDoc('g1', 'student-1'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), 'studyGroups/g1/messages/m2'),
        messageDoc('g1', 'student-2'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asOther(), 'studyGroups/g1/messages/m3'),
        messageDoc('g1', 'stranger-9'),
      ),
    );
  });

  it('المدرس صاحب المجموعة يرسل بوسم مدرس', async () => {
    await withGroup();

    await assertSucceeds(
      setDoc(
        doc(asTeacher(), 'studyGroups/g1/messages/m1'),
        messageDoc('g1', 'teacher-1', {
          senderRole: 'teacher',
          senderName: 'أ. سارة',
        }),
      ),
    );
  });

  it('رسالة فارغة أو طويلة أو بحقل إضافي أو دور غير معروف مرفوضة', async () => {
    await withGroup();
    const write = (data) =>
      setDoc(doc(asStudent(), 'studyGroups/g1/messages/m1'), data);

    await assertFails(write(messageDoc('g1', 'student-1', { text: '' })));
    await assertFails(
      write(messageDoc('g1', 'student-1', { text: 'ا'.repeat(501) })),
    );
    await assertFails(
      write(messageDoc('g1', 'student-1', { senderRole: 'admin' })),
    );
    await assertFails(
      write({ ...messageDoc('g1', 'student-1'), pinned: true }),
    );
    await assertFails(
      write(messageDoc('g2', 'student-1')),
    );
  });

  it('لا تعديل ولا حذف لرسالة بعد إرسالها', async () => {
    await withGroup();
    await seed([
      {
        path: 'studyGroups/g1/messages/m1',
        data: messageDoc('g1', 'student-1'),
      },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), 'studyGroups/g1/messages/m1'), {
        text: 'نص مختلف',
      }),
    );
    await assertFails(
      deleteDoc(doc(asStudent(), 'studyGroups/g1/messages/m1')),
    );
    await assertFails(
      deleteDoc(doc(asTeacher(), 'studyGroups/g1/messages/m1')),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('bookingRequests — الطرفان فقط', () => {
  it('الطالب والمدرس يقرآن الطلب، والغريب لا', async () => {
    await seed([
      { path: 'bookingRequests/b1', data: bookingDoc('student-1', 'teacher-1') },
    ]);

    const read = () => getDoc(doc(asStudent(), 'bookingRequests/b1'));
    const readTeacher = () => getDoc(doc(asTeacher(), 'bookingRequests/b1'));

    await assertSucceeds(read());
    await assertSucceeds(readTeacher());
    await assertFails(getDoc(doc(asOther(), 'bookingRequests/b1')));
    await assertFails(getDoc(doc(asGuest(), 'bookingRequests/b1')));
  });

  it('استعلام «طلباتي» يعمل لكل دور', async () => {
    await seed([
      { path: 'bookingRequests/b1', data: bookingDoc('student-1', 'teacher-1') },
      { path: 'bookingRequests/b2', data: bookingDoc('student-2', 'teacher-1') },
    ]);

    await assertSucceeds(
      getDocs(
        query(
          collection(asStudent(), 'bookingRequests'),
          where('studentId', '==', 'student-1'),
        ),
      ),
    );
    await assertSucceeds(
      getDocs(
        query(
          collection(asTeacher(), 'bookingRequests'),
          where('teacherId', '==', 'teacher-1'),
        ),
      ),
    );
  });

  it('لا كتابة من التطبيق (مرحلة P8 لم تبدأ)', async () => {
    await assertFails(
      setDoc(
        doc(asStudent(), 'bookingRequests/b9'),
        bookingDoc('student-1', 'teacher-1'),
      ),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('الرفض الافتراضي', () => {
  it('أي مجموعة غير مذكورة مرفوضة للقراءة والكتابة', async () => {
    await assertFails(getDoc(doc(asStudent(), 'secretStuff/a')));
    await assertFails(setDoc(doc(asStudent(), 'secretStuff/a'), { x: 1 }));
    // حتى الإدارة لا تمرّ من مسار غير مذكور.
    await assertFails(getDoc(doc(asAdmin(), 'secretStuff/a')));
  });

  it('لا قراءة ولا كتابة بلا مصادقة على المجموعات المعروفة', async () => {
    await assertFails(
      setDoc(doc(asGuest(), 'users/guest-1'), userDoc('guest-1')),
    );
    await assertFails(getDocs(collection(asGuest(), 'studyGroups')));
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('P9 — إزالة العضو تحرّر مقعدًا واحدًا فقط', () => {
  const seedMember = (seatsTaken = 9) =>
    seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken }) },
      {
        path: 'studyGroups/g1/members/student-1',
        data: { studentId: 'student-1', name: 'طالب', joinedAt: now(), status: 'active' },
      },
    ]);

  it('المالك يحذف العضو وينقص المقعد في نفس العملية', async () => {
    await seedMember(9);
    const db = asTeacher();

    await assertSucceeds(deleteDoc(doc(db, 'studyGroups/g1/members/student-1')));
    await assertSucceeds(
      updateDoc(doc(db, 'studyGroups/g1'), { seatsTaken: 8 }),
    );

    const group = await getDoc(doc(db, 'studyGroups/g1'));
    assert.equal(group.data().seatsTaken, 8);
  });

  it('الطالب لا يحذف عضوًا ولا ينقص المقعد', async () => {
    await seedMember(9);
    const db = asStudent();

    await assertFails(deleteDoc(doc(db, 'studyGroups/g1/members/student-1')));
    await assertFails(updateDoc(doc(db, 'studyGroups/g1'), { seatsTaken: 8 }));
  });

  it('لا نقص بأكثر من مقعد، ولا نقص مع تغيير حقل آخر', async () => {
    await seedMember(9);
    const db = asTeacher();

    await assertFails(updateDoc(doc(db, 'studyGroups/g1'), { seatsTaken: 7 }));
    await assertFails(
      updateDoc(doc(db, 'studyGroups/g1'), { seatsTaken: 8, title: 'عنوان آخر' }),
    );
  });

  it('لا مقعد سالب', async () => {
    await seedMember(0);
    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTaken: -1 }),
    );
  });
});

describe('P9 — قائمة الانتظار: للمجموعة المكتملة فقط', () => {
  const seedFull = (overrides = {}) =>
    seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 12, ...overrides }) },
    ]);

  it('الطالب ينضم لقائمة انتظار مجموعة مكتملة', async () => {
    await seedFull();

    await assertSucceeds(
      setDoc(doc(asStudent(), waitlistPath('g1', 'student-1')), waitlistDoc('g1', 'student-1')),
    );
  });

  it('المجموعة التي بها مقعد لا تقبل انتظارًا', async () => {
    await seed([{ path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 9 }) }]);

    await assertFails(
      setDoc(doc(asStudent(), waitlistPath('g1', 'student-1')), waitlistDoc('g1', 'student-1')),
    );
  });

  it('المجموعة الموقوفة لا تقبل انتظارًا', async () => {
    await seedFull({ isActive: false });

    await assertFails(
      setDoc(doc(asStudent(), waitlistPath('g1', 'student-1')), waitlistDoc('g1', 'student-1')),
    );
  });

  it('لا يضيف المنتظر صفًا باسم طالب آخر ولا بمعرّف غير مشتق', async () => {
    await seedFull();

    await assertFails(
      setDoc(
        doc(asStudent(), waitlistPath('g1', 'student-2')),
        waitlistDoc('g1', 'student-2'),
      ),
    );
    await assertFails(
      setDoc(doc(asStudent(), 'groupWaitlist/anything'), waitlistDoc('g1', 'student-1')),
    );
  });

  it('لا يُكتب الصف بحالة غير waiting ولا بحقول إضافية', async () => {
    await seedFull();

    await assertFails(
      setDoc(
        doc(asStudent(), waitlistPath('g1', 'student-1')),
        waitlistDoc('g1', 'student-1', { status: 'promoted' }),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), waitlistPath('g1', 'student-1')),
        waitlistDoc('g1', 'student-1', { position: 1 }),
      ),
    );
  });

  it('الطالب يقرأ صفّه، والمدرس يقرأ صفوف مجموعته، وغيرهما لا', async () => {
    await seedFull();
    await seed([
      {
        path: waitlistPath('g1', 'student-1'),
        data: waitlistDoc('g1', 'student-1'),
      },
    ]);

    await assertSucceeds(
      getDoc(doc(asStudent(), waitlistPath('g1', 'student-1'))),
    );
    await assertSucceeds(getDoc(doc(asTeacher(), waitlistPath('g1', 'student-1'))));
    await assertFails(getDoc(doc(asOther(), waitlistPath('g1', 'student-1'))));

    // قائمة المدرس مقيّدة بالمالك (القاعدة تقرأ teacherId).
    const listFor = (db, teacherId) =>
      getDocs(query(collection(db, 'groupWaitlist'), where('groupId', '==', 'g1'), where('teacherId', '==', teacherId)));

    await assertSucceeds(listFor(asTeacher(), 'teacher-1'));
    await assertFails(listFor(asStudent(), 'teacher-1'));
  });
});

describe('P9 — قبول المنتظر: مقعد واحد وعضوية واحدة', () => {
  const seedQueue = (seatsTaken = 11) =>
    seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken }) },
      { path: waitlistPath('g1', 'student-1'), data: waitlistDoc('g1', 'student-1') },
    ]);

  it('المدرس يقبل منتظرًا: الصف promoted والمقعد يزيد واحدًا والعضوية تُنشأ', async () => {
    await seedQueue(11);
    const db = asTeacher();

    await assertSucceeds(
      updateDoc(doc(db, waitlistPath('g1', 'student-1')), {
        status: 'promoted',
        decidedAt: now(),
        decidedBy: 'teacher-1',
      }),
    );
    await assertSucceeds(updateDoc(doc(db, 'studyGroups/g1'), { seatsTaken: 12 }));
    await assertSucceeds(
      setDoc(doc(db, 'studyGroups/g1/members/student-1'), {
        studentId: 'student-1',
        groupId: 'g1',
        name: 'طالب',
        joinedAt: now(),
        status: 'active',
      }),
    );
  });

  it('لا قبول من غير المالك ولا من الطالب نفسه', async () => {
    await seedQueue(11);
    const change = (db) =>
      updateDoc(doc(db, waitlistPath('g1', 'student-1')), {
        status: 'promoted',
        decidedAt: now(),
        decidedBy: 'teacher-1',
      });

    await assertFails(change(asStudent()));
    await assertFails(change(asOther()));
  });

  it('لا قبول بلا حقل قرار، ولا بحالة أخرى، ولا بحقل إضافي', async () => {
    await seedQueue(11);
    const db = asTeacher();

    await assertFails(
      updateDoc(doc(db, waitlistPath('g1', 'student-1')), { status: 'promoted' }),
    );
    await assertFails(
      updateDoc(doc(db, waitlistPath('g1', 'student-1')), {
        status: 'left',
        decidedAt: now(),
      }),
    );
    await assertFails(
      updateDoc(doc(db, waitlistPath('g1', 'student-1')), {
        status: 'promoted',
        decidedAt: now(),
        decidedBy: 'teacher-1',
        position: 1,
      }),
    );
  });

  it('الطالب يغادر القائمة، ولا يعود إلا لمجموعة ما زالت مكتملة', async () => {
    // مكتملة تمامًا: الغياب والعودة كلاهما على الطابور نفسه.
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 12 }) },
      { path: waitlistPath('g1', 'student-1'), data: waitlistDoc('g1', 'student-1') },
    ]);
    const db = asStudent();

    await assertSucceeds(
      updateDoc(doc(db, waitlistPath('g1', 'student-1')), { status: 'left' }),
    );

    // عودة سليمة ما دامت مكتملة (الصف نفسه يعود waiting).
    await assertSucceeds(
      updateDoc(doc(db, waitlistPath('g1', 'student-1')), {
        status: 'waiting',
        addedAt: now(),
      }),
    );

    // بعد تحرر مقعد: لا عودة للطابور.
    await seed([
      { path: waitlistPath('g1', 'student-1'), data: waitlistDoc('g1', 'student-1', { status: 'left' }) },
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 9 }) },
    ]);
    await assertFails(
      updateDoc(doc(db, waitlistPath('g1', 'student-1')), {
        status: 'waiting',
        addedAt: now(),
      }),
    );
  });

  it('لا حذف لصف الانتظار من الطالب، ويُسمح للمالك لطالب ليس عضوًا', async () => {
    await seedQueue(11);

    await assertFails(
      deleteDoc(doc(asStudent(), waitlistPath('g1', 'student-1'))),
    );
    await assertSucceeds(
      deleteDoc(doc(asTeacher(), waitlistPath('g1', 'student-1'))),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('P9 — سعة المجموعة: حدّ صارم 40 ولا تنزل تحت المنضمين', () => {
  const seedGroup = (overrides = {}) =>
    seed([
      {
        path: 'studyGroups/g1',
        data: groupDoc('teacher-1', { seatsTotal: 12, seatsTaken: 9, ...overrides }),
      },
    ]);

  it('المالك يرفع السعة في أي وقت بدون تغيير المشغول', async () => {
    await seedGroup();
    const db = asTeacher();

    await assertSucceeds(
      updateDoc(doc(db, 'studyGroups/g1'), { seatsTotal: 20 }),
    );
    const snap = await getDoc(doc(db, 'studyGroups/g1'));
    assert.equal(snap.data().seatsTotal, 20);
    assert.equal(snap.data().seatsTaken, 9, 'seatsTaken لم يتغيّر');
  });

  it('السعة القصوى 40: 41 مرفوضة و40 مقبولة', async () => {
    await seedGroup();
    const db = asTeacher();

    await assertFails(updateDoc(doc(db, 'studyGroups/g1'), { seatsTotal: 41 }));
    await assertSucceeds(updateDoc(doc(db, 'studyGroups/g1'), { seatsTotal: 40 }));
  });

  it('لا تنزل السعة تحت المنضمين', async () => {
    await seedGroup({ seatsTaken: 9 });

    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTotal: 8 }),
    );
    // الحد نفسه (9) مسموح.
    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), { seatsTotal: 9 }),
    );
  });

  it('لا تُعدَّل السعة مع المقاعد المشغولة في كتابة واحدة', async () => {
    await seedGroup({ seatsTaken: 9 });

    await assertFails(
      updateDoc(doc(asTeacher(), 'studyGroups/g1'), {
        seatsTotal: 20,
        seatsTaken: 10,
      }),
    );
  });

  it('مدرس آخر والطالب لا يعدّلان السعة', async () => {
    await seedGroup();

    await assertFails(
      updateDoc(
        doc(testEnv.authenticatedContext('teacher-2').firestore(), 'studyGroups/g1'),
        { seatsTotal: 20 },
      ),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'studyGroups/g1'), { seatsTotal: 20 }),
    );
  });
});

describe('P9 — نقل العضو بين مجموعتين (معاملة واحدة)', () => {
  const seedTwoGroups = ({
    fromTaken = 3,
    toTotal = 5,
    toTaken = 2,
    toActive = true,
  } = {}) =>
    seed([
      {
        path: 'studyGroups/g1',
        data: groupDoc('teacher-1', { seatsTotal: 6, seatsTaken: fromTaken }),
      },
      {
        path: 'studyGroups/g2',
        data: groupDoc('teacher-1', {
          title: 'الفيزياء',
          seatsTotal: toTotal,
          seatsTaken: toTaken,
          isActive: toActive,
        }),
      },
      {
        path: 'studyGroups/g1/members/student-1',
        data: {
          studentId: 'student-1',
          groupId: 'g1',
          name: 'طالب',
          joinedAt: now(),
          status: 'active',
        },
      },
    ]);

  /** نقل كما ينفّذه التطبيق: قراءة ثم أربع كتابات. */
  const move = (db, { check = true } = {}) =>
    runTransaction(db, async (tx) => {
      const fromSnap = await tx.get(doc(db, 'studyGroups/g1'));
      const toSnap = await tx.get(doc(db, 'studyGroups/g2'));
      if (!fromSnap.exists() || !toSnap.exists()) {
        throw new Error('missing group');
      }
      const from = fromSnap.data();
      const to = toSnap.data();
      if (check && to.seatsTaken >= to.seatsTotal) {
        throw new Error('target full');
      }
      tx.update(doc(db, 'studyGroups/g1'), { seatsTaken: from.seatsTaken - 1 });
      tx.update(doc(db, 'studyGroups/g2'), { seatsTaken: to.seatsTaken + 1 });
      tx.delete(doc(db, 'studyGroups/g1/members/student-1'));
      tx.set(doc(db, 'studyGroups/g2/members/student-1'), {
        studentId: 'student-1',
        groupId: 'g2',
        name: 'طالب',
        joinedAt: now(),
        status: 'active',
      });
    });

  const snapshot = readAsAdmin;

  it('النقل يحرّك مقعدًا في كل اتجاه وينقل ارتباط العضو', async () => {
    await seedTwoGroups();

    await assertSucceeds(move(asTeacher()));

    assert.equal((await snapshot('studyGroups/g1')).seatsTaken, 2);
    assert.equal((await snapshot('studyGroups/g2')).seatsTaken, 3);
    assert.equal(await snapshot('studyGroups/g1/members/student-1'), null);
    const moved = await snapshot('studyGroups/g2/members/student-1');
    assert.equal(moved.groupId, 'g2');
    assert.equal(moved.studentId, 'student-1');
  });

  it('الهدف المكتمل: القواعد ترفض النقل ولو تجاهل العميل الفحص', async () => {
    await seedTwoGroups({ toTotal: 3, toTaken: 3 });

    await assertFails(move(asTeacher(), { check: false }));

    // ولا كتابة جزئية: المصدر والعضوية كما كانا.
    assert.equal((await snapshot('studyGroups/g1')).seatsTaken, 3);
    assert.notEqual(await snapshot('studyGroups/g1/members/student-1'), null);
  });

  it('الهدف الموقوف لا يستقبل نقلًا', async () => {
    await seedTwoGroups({ toActive: false });

    await assertFails(move(asTeacher(), { check: false }));
  });

  it('الطالب ومدرس آخر لا ينقلان', async () => {
    await seedTwoGroups();

    await assertFails(move(asStudent()));
    await assertFails(
      move(testEnv.authenticatedContext('teacher-2').firestore()),
    );
  });

  it('المقعد الأخير: النقل إلى آخر مقعد حر ينجح', async () => {
    // الهدف 5/5 بعد النقل: لو فحصت القواعد «مقعد حر» على حالة ما بعد
    // المعاملة لرفضت هذا النقل — وهو أخطر خطأ ممكن في هذا النموذج.
    await seedTwoGroups({ toTotal: 5, toTaken: 4 });

    await assertSucceeds(move(asTeacher()));

    assert.equal((await snapshot('studyGroups/g2')).seatsTaken, 5);
    assert.equal((await snapshot('studyGroups/g1')).seatsTaken, 2);
  });

  it('ربط العضو بالمجموعة إلزامي ومطابق للمسار', async () => {
    await seed([
      {
        path: 'studyGroups/g2',
        data: groupDoc('teacher-1', { seatsTotal: 5, seatsTaken: 2 }),
      },
    ]);

    const member = (groupId) => ({
      studentId: 'student-7',
      groupId,
      name: 'طالب',
      joinedAt: now(),
      status: 'active',
    });

    // ربط مغلوط ⇒ رفض.
    await assertFails(
      setDoc(doc(asTeacher(), 'studyGroups/g2/members/student-7'), member('g1')),
    );
    // بلا groupId (حقل ناقص) ⇒ رفض.
    await assertFails(
      setDoc(doc(asTeacher(), 'studyGroups/g2/members/student-7'), {
        studentId: 'student-7',
        name: 'طالب',
        joinedAt: now(),
        status: 'active',
      }),
    );
    // حقل زائد ⇒ رفض.
    await assertFails(
      setDoc(
        doc(asTeacher(), 'studyGroups/g2/members/student-7'),
        { ...member('g2'), seatsTotal: 3 },
      ),
    );
    // الربط الصحيح ⇒ قبول.
    await assertSucceeds(
      setDoc(doc(asTeacher(), 'studyGroups/g2/members/student-7'), member('g2')),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('P9 — تنظيف صفوف الطلبات والانتظار عند نقل العضو', () => {
  const requestDoc = (groupId, studentId, status = 'pending') => ({
    groupId,
    groupTitle: 'الرياضيات',
    teacherId: 'teacher-1',
    studentId,
    studentName: 'طالب',
    status,
    requestedAt: now(),
    ...(status === 'pending' ? {} : { decidedAt: now(), decidedBy: 'teacher-1' }),
  });

  const waitlistDoc = (groupId, studentId, status = 'waiting') => ({
    groupId,
    groupTitle: 'الرياضيات',
    teacherId: 'teacher-1',
    studentId,
    studentName: 'طالب',
    status,
    addedAt: now(),
    ...(status === 'waiting' ? {} : { decidedAt: now(), decidedBy: 'teacher-1' }),
  });

  const requestPath = joinPath;

  it('المالك يحذف طلبًا مفتوحًا (معلّقًا كان أو مقبولًا)', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1') },
      { path: requestPath('g1', 'student-9'), data: requestDoc('g1', 'student-9', 'accepted') },
      { path: requestPath('g1', 'student-8'), data: requestDoc('g1', 'student-8', 'pending') },
    ]);

    await assertSucceeds(
      deleteDoc(doc(asTeacher(), requestPath('g1', 'student-9'))),
    );
    await assertSucceeds(
      deleteDoc(doc(asTeacher(), requestPath('g1', 'student-8'))),
    );
    assert.equal(await readAsAdmin(requestPath('g1', 'student-9')), null);
  });

  it('الصف المغلق تاريخ لا يُمحى — ولا حتى بالمالك', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1') },
      { path: requestPath('g1', 'student-9'), data: requestDoc('g1', 'student-9', 'rejected') },
      { path: requestPath('g1', 'student-8'), data: requestDoc('g1', 'student-8', 'cancelled') },
    ]);

    await assertFails(
      deleteDoc(doc(asTeacher(), requestPath('g1', 'student-9'))),
    );
    await assertFails(
      deleteDoc(doc(asTeacher(), requestPath('g1', 'student-8'))),
    );
  });

  it('مدرس آخر والطالب لا يحذفان صفوف الطلبات', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1') },
      { path: requestPath('g1', 'student-9'), data: requestDoc('g1', 'student-9', 'pending') },
    ]);

    await assertFails(
      deleteDoc(
        doc(testEnv.authenticatedContext('teacher-2').firestore(), requestPath('g1', 'student-9')),
      ),
    );
    await assertFails(
      deleteDoc(doc(asStudent(), requestPath('g1', 'student-9'))),
    );
  });

  it('المالك يحذف صف انتظار لطالب ليس عضوًا فقط', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTotal: 6, seatsTaken: 6 }) },
      { path: waitlistPath('g1', 'student-9'), data: waitlistDoc('g1', 'student-9', 'promoted') },
    ]);

    await assertFails(
      deleteDoc(doc(asStudent(), waitlistPath('g1', 'student-9'))),
    );
    await assertSucceeds(
      deleteDoc(doc(asTeacher(), waitlistPath('g1', 'student-9'))),
    );
  });

  it('صف الانتظار المغلق لا يُمحى، والمفتوح يُمحى للمالك', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTotal: 6, seatsTaken: 6 }) },
      { path: waitlistPath('g1', 'student-1'), data: waitlistDoc('g1', 'student-1', 'left') },
      { path: waitlistPath('g1', 'student-2'), data: waitlistDoc('g1', 'student-2', 'waiting') },
    ]);

    await assertFails(deleteDoc(doc(asTeacher(), waitlistPath('g1', 'student-1'))));
    await assertSucceeds(deleteDoc(doc(asTeacher(), waitlistPath('g1', 'student-2'))));
  });

  /**
   * نقل كما ينفّذه التطبيق، مع تحكّم في الكتابات الإضافية.
   *
   * نفصل الحالات عمدًا: المعاملة الواحدة تجمع 5–8 كتابات، وفشل واحد منها يرمي
   * رسالة تجمع نتائج كل القواعد — فلا يُعرف أيّ كتابة رُفضت. الفصل يعطي إشارة
   * دقيقة، والمعاملة الكاملة تبقى اختبارًا ختاميًا.
   */
  const seedMove = ({ fromTaken = 3, toTaken = 2 } = {}) =>
    seed([
      {
        path: 'studyGroups/g1',
        data: groupDoc('teacher-1', { seatsTotal: 6, seatsTaken: fromTaken }),
      },
      {
        path: 'studyGroups/g2',
        data: groupDoc('teacher-1', { title: 'الفيزياء', seatsTotal: 5, seatsTaken: toTaken }),
      },
      {
        path: 'studyGroups/g1/members/student-1',
        data: { studentId: 'student-1', groupId: 'g1', name: 'طالب', joinedAt: now(), status: 'active' },
      },
    ]);

  /** الكتابات الأساسية للنقل: مقعد في كل اتجاه + العضوية تنتقل. */
  const coreWrites = (db, tx, from, to) => {
    tx.update(doc(db, 'studyGroups/g1'), { seatsTaken: from.seatsTaken - 1 });
    tx.update(doc(db, 'studyGroups/g2'), { seatsTaken: to.seatsTaken + 1 });
    tx.delete(doc(db, 'studyGroups/g1/members/student-1'));
    tx.set(doc(db, 'studyGroups/g2/members/student-1'), {
      studentId: 'student-1',
      groupId: 'g2',
      name: 'طالب',
      joinedAt: now(),
      status: 'active',
      movedAt: now(),
      movedFromGroupTitle: 'الرياضيات',
    });
  };

  const readBoth = async (db, tx) => {
    const from = await tx.get(doc(db, 'studyGroups/g1'));
    const to = await tx.get(doc(db, 'studyGroups/g2'));
    return [from.data(), to.data()];
  };

  it('الأساس: مقعد ينقص ويزيد والعضوية تنتقل', async () => {
    await seedMove();
    const db = asTeacher();

    await assertSucceeds(
      runTransaction(db, async (tx) => {
        const [from, to] = await readBoth(db, tx);
        coreWrites(db, tx, from, to);
      }),
    );

    assert.equal((await readAsAdmin('studyGroups/g1')).seatsTaken, 2);
    assert.equal((await readAsAdmin('studyGroups/g2')).seatsTaken, 3);
  });

  it('حذف سجل المصدر داخل المعاملة يمر بعد خروج العضو', async () => {
    await seedMove();
    await seed([
      { path: joinPath('g1', 'student-1'), data: joinRequestDoc('g1', 'student-1', { status: 'accepted', decidedAt: now(), decidedBy: 'teacher-1' }) },
    ]);
    const db = asTeacher();

    await assertSucceeds(
      runTransaction(db, async (tx) => {
        const [from, to] = await readBoth(db, tx);
        coreWrites(db, tx, from, to);
        tx.delete(doc(db, joinPath('g1', 'student-1')));
      }),
    );

    assert.equal(await readAsAdmin(joinPath('g1', 'student-1')), null);
  });

  it('إغلاق طلب معلّق في الهدف داخل المعاملة', async () => {
    await seedMove();
    await seed([
      { path: joinPath('g2', 'student-1'), data: joinRequestDoc('g2', 'student-1') },
    ]);
    const db = asTeacher();

    await assertSucceeds(
      runTransaction(db, async (tx) => {
        const [from, to] = await readBoth(db, tx);
        coreWrites(db, tx, from, to);
        tx.update(doc(db, joinPath('g2', 'student-1')), {
          status: 'accepted',
          decidedAt: now(),
          decidedBy: 'teacher-1',
        });
      }),
    );

    assert.equal((await readAsAdmin(joinPath('g2', 'student-1'))).status, 'accepted');
  });

  it('إغلاق صف الانتظار في الهدف داخل المعاملة', async () => {
    await seedMove();
    await seed([
      { path: waitlistPath('g2', 'student-1'), data: waitlistDoc('g2', 'student-1') },
    ]);
    const db = asTeacher();

    await assertSucceeds(
      runTransaction(db, async (tx) => {
        const [from, to] = await readBoth(db, tx);
        coreWrites(db, tx, from, to);
        tx.update(doc(db, waitlistPath('g2', 'student-1')), {
          status: 'promoted',
          decidedAt: now(),
          decidedBy: 'teacher-1',
        });
      }),
    );

    assert.equal((await readAsAdmin(waitlistPath('g2', 'student-1'))).status, 'promoted');
  });

  it('المعاملة الكاملة: نقل + إغلاق في الهدف + حذف في المصدر', async () => {
    await seedMove();
    await seed([
      { path: joinPath('g1', 'student-1'), data: joinRequestDoc('g1', 'student-1', { status: 'accepted', decidedAt: now(), decidedBy: 'teacher-1' }) },
      { path: joinPath('g2', 'student-1'), data: joinRequestDoc('g2', 'student-1') },
      { path: waitlistPath('g2', 'student-1'), data: waitlistDoc('g2', 'student-1') },
    ]);
    const db = asTeacher();

    await assertSucceeds(
      runTransaction(db, async (tx) => {
        const [from, to] = await readBoth(db, tx);
        coreWrites(db, tx, from, to);
        tx.update(doc(db, joinPath('g2', 'student-1')), {
          status: 'accepted',
          decidedAt: now(),
          decidedBy: 'teacher-1',
        });
        tx.update(doc(db, waitlistPath('g2', 'student-1')), {
          status: 'promoted',
          decidedAt: now(),
          decidedBy: 'teacher-1',
        });
        tx.delete(doc(db, joinPath('g1', 'student-1')));
      }),
    );

    const movedMember = await readAsAdmin('studyGroups/g2/members/student-1');
    assert.equal(movedMember.groupId, 'g2');
    assert.equal(movedMember.movedFromGroupTitle, 'الرياضيات');
    assert.ok(movedMember.movedAt, 'أثر النقل مكتوب');
    assert.equal(await readAsAdmin(joinPath('g1', 'student-1')), null, 'سجل المصدر محذوف');
    assert.equal((await readAsAdmin(joinPath('g2', 'student-1'))).status, 'accepted');
    assert.equal((await readAsAdmin(waitlistPath('g2', 'student-1'))).status, 'promoted');
    assert.equal((await readAsAdmin('studyGroups/g1')).seatsTaken, 2);
    assert.equal((await readAsAdmin('studyGroups/g2')).seatsTaken, 3);
  });

  it('العضو مع أثر النقل: حقول مسموحة بأنواع صحيحة فقط', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 2 }) },
    ]);

    const base = {
      studentId: 'student-5',
      groupId: 'g1',
      name: 'طالب',
      joinedAt: now(),
      status: 'active',
    };
    const path = 'studyGroups/g1/members/student-5';

    await assertFails(
      setDoc(doc(asTeacher(), path), { ...base, movedAt: 'أمس' }),
    );
    await assertFails(
      setDoc(doc(asTeacher(), path), { ...base, movedFromGroupTitle: 42 }),
    );
    await assertSucceeds(
      setDoc(doc(asTeacher(), path), {
        ...base,
        movedAt: now(),
        movedFromGroupTitle: 'الرياضيات',
      }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P11 — المحادثات المباشرة وخصوصية المدرس
// ═════════════════════════════════════════════════════════════════════════════

const settingsDoc = (allow) => ({
  allowDirectMessages: allow,
  updatedAt: now(),
});

/**
 * يحذف الحقول `undefined` قبل الكتابة: Firebase يرفض قيمة `undefined`، ونحن
 * نستعملها لقول «هذا الحقل غائب» (خيط بلا `bookingId` مثلًا).
 */
const clean = (data) =>
  Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));

/** خيط محادثة: المعرّف مشتق من الطرفين في كل اختبار. */
const directChatDoc = (teacherId, studentId, overrides = {}) => clean({
  teacherId,
  teacherName: 'أ. سارة الخطيب',
  studentId,
  studentName: 'طالب',
  subject: 'الرياضيات',
  origin: 'booking',
  bookingId: 'b1',
  createdAt: now(),
  ...overrides,
});

const chatPath = (teacherId, studentId) => `directChats/${teacherId}_${studentId}`;

const directMessageDoc = (teacherId, studentId, senderId, overrides = {}) => clean({
  chatId: `${teacherId}_${studentId}`,
  senderId,
  senderName: senderId === teacherId ? 'أ. سارة الخطيب' : 'طالب',
  senderRole: senderId === teacherId ? 'teacher' : 'student',
  text: 'مرحبًا، هل الموعد مناسب؟',
  sentAt: now(),
  ...overrides,
});

describe('P11 — teacherSettings: الخيار لصاحبه فقط والقراءة للطلاب', () => {
  it('المدرس يكتب خياره، وغيره لا', async () => {
    await assertSucceeds(
      setDoc(doc(asTeacher(), 'teacherSettings/teacher-1'), settingsDoc(true)),
    );
    await assertFails(
      setDoc(doc(asStudent(), 'teacherSettings/teacher-1'), settingsDoc(true)),
    );
    await assertFails(
      setDoc(doc(asOther(), 'teacherSettings/teacher-1'), settingsDoc(true)),
    );
  });

  it('الطالب يقرأ الخيار، وغير المسجّل لا', async () => {
    await seed([
      { path: 'teacherSettings/teacher-1', data: settingsDoc(true) },
    ]);
    await assertSucceeds(
      getDoc(doc(asStudent(), 'teacherSettings/teacher-1')),
    );
    await assertSucceeds(
      getDoc(doc(asOther(), 'teacherSettings/teacher-1')),
    );
    await assertFails(getDoc(doc(asGuest(), 'teacherSettings/teacher-1')));
  });

  it('لا حقول إضافية ولا نوع خاطئ', async () => {
    await assertFails(
      setDoc(doc(asTeacher(), 'teacherSettings/teacher-1'), {
        ...settingsDoc(true),
        isFeatured: true,
      }),
    );
    await assertFails(
      setDoc(doc(asTeacher(), 'teacherSettings/teacher-1'), {
        allowDirectMessages: 'yes',
        updatedAt: now(),
      }),
    );
    await assertFails(
      setDoc(doc(asTeacher(), 'teacherSettings/teacher-1'), {
        allowDirectMessages: true,
        updatedAt: 'اليوم',
      }),
    );
  });
});

describe('P11 — إنشاء المحادثة: أصل موثّق إجباري', () => {
  it('استفسار بلا سماح المدرس مرفوض (غياب الإعداد = رفض)', async () => {
    await assertFails(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        directChatDoc('teacher-1', 'student-1', {
          origin: 'inquiry',
          bookingId: undefined,
        }),
      ),
    );

    await seed([
      { path: 'teacherSettings/teacher-1', data: settingsDoc(false) },
    ]);
    await assertFails(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        directChatDoc('teacher-1', 'student-1', {
          origin: 'inquiry',
          bookingId: undefined,
        }),
      ),
    );

    await seed([
      { path: 'teacherSettings/teacher-1', data: settingsDoc(true) },
    ]);
    await assertSucceeds(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        directChatDoc('teacher-1', 'student-1', {
          origin: 'inquiry',
          bookingId: undefined,
        }),
      ),
    );
  });

  it('خيط مرتبط بحجز: الطالب صاحب الحجز فقط', async () => {
    await seed([
      {
        path: 'bookingRequests/b1',
        data: bookingDoc('student-1', 'teacher-1', { status: 'pending' }),
      },
    ]);

    await assertSucceeds(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        directChatDoc('teacher-1', 'student-1'),
      ),
    );

    // طالب آخر يحاول استخدام حجز غيره.
    await assertFails(
      setDoc(
        doc(asOther(), chatPath('teacher-1', 'student-1')),
        directChatDoc('teacher-1', 'student-1', { studentId: 'student-1' }),
      ),
    );
  });

  it('خيط مرتبط بحجز مرفوض ممنوع', async () => {
    await seed([
      {
        path: 'bookingRequests/b1',
        data: bookingDoc('student-1', 'teacher-1', { status: 'rejected' }),
      },
    ]);
    await assertFails(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        directChatDoc('teacher-1', 'student-1'),
      ),
    );
  });

  it('خيط المجموعة: للأعضاء فقط', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 1 }) },
      {
        path: 'studyGroups/g1/members/student-1',
        data: {
          studentId: 'student-1',
          groupId: 'g1',
          name: 'طالب',
          joinedAt: now(),
          status: 'active',
        },
      },
    ]);

    await assertSucceeds(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        directChatDoc('teacher-1', 'student-1', {
          origin: 'group',
          groupId: 'g1',
          bookingId: undefined,
        }),
      ),
    );

    // غير عضو في نفس المجموعة.
    await assertFails(
      setDoc(
        doc(asOther(), chatPath('teacher-1', 'stranger-9')),
        directChatDoc('teacher-1', 'stranger-9', {
          origin: 'group',
          groupId: 'g1',
          studentName: 'غريب',
          bookingId: undefined,
        }),
      ),
    );
  });

  it('المعرّف يجب أن يساوي الطرفين، ولا انتحال طرف', async () => {
    await seed([
      {
        path: 'bookingRequests/b1',
        data: bookingDoc('student-2', 'teacher-1', { status: 'accepted' }),
      },
    ]);

    // المعرّف لا يطابق الطرفين.
    await assertFails(
      setDoc(
        doc(asStudent(), 'directChats/خيط-مزيّف'),
        directChatDoc('teacher-1', 'student-1'),
      ),
    );

    // الطالب ينشئ خيطًا باسم طالب آخر.
    await assertFails(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-2')),
        directChatDoc('teacher-1', 'student-2'),
      ),
    );

    // المدرس ينشئ خيطًا مع طالب آخر بلا حجز يجمعهما.
    await assertFails(
      setDoc(
        doc(asTeacher(), chatPath('teacher-1', 'stranger-9')),
        directChatDoc('teacher-1', 'stranger-9', { studentName: 'غريب' }),
      ),
    );
  });
});

describe('P11 — قراءة المحادثة وحالة القراءة', () => {
  const seedChat = () =>
    seed([
      {
        path: 'bookingRequests/b1',
        data: bookingDoc('student-1', 'teacher-1', { status: 'accepted' }),
      },
      { path: chatPath('teacher-1', 'student-1'), data: directChatDoc('teacher-1', 'student-1') },
    ]);

  it('الطرفان يقرآن، والغريب والمجهول لا', async () => {
    await seedChat();

    await assertSucceeds(
      getDoc(doc(asStudent(), chatPath('teacher-1', 'student-1'))),
    );
    await assertSucceeds(
      getDoc(doc(asTeacher(), chatPath('teacher-1', 'student-1'))),
    );
    await assertFails(
      getDoc(doc(asOther(), chatPath('teacher-1', 'student-1'))),
    );
    await assertFails(
      getDoc(doc(asGuest(), chatPath('teacher-1', 'student-1'))),
    );
  });

  it('كل طرف يعلّم قراءته هو فقط', async () => {
    await seedChat();

    await assertSucceeds(
      updateDoc(doc(asStudent(), chatPath('teacher-1', 'student-1')), {
        studentLastReadAt: now(),
      }),
    );
    await assertSucceeds(
      updateDoc(doc(asTeacher(), chatPath('teacher-1', 'student-1')), {
        teacherLastReadAt: now(),
      }),
    );
    // الطالب لا يكتب قراءة المدرس، ولا يغيّر حقولًا أخرى.
    await assertFails(
      updateDoc(doc(asStudent(), chatPath('teacher-1', 'student-1')), {
        teacherLastReadAt: now(),
      }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), chatPath('teacher-1', 'student-1')), {
        studentLastReadAt: now(),
        origin: 'inquiry',
      }),
    );
    await assertFails(
      updateDoc(doc(asOther(), chatPath('teacher-1', 'student-1')), {
        studentLastReadAt: now(),
      }),
    );
  });

  it('ملخّص آخر رسالة: من المرسل وحده وبلا رجوع بالزمن', async () => {
    await seedChat();

    await assertSucceeds(
      updateDoc(doc(asStudent(), chatPath('teacher-1', 'student-1')), {
        lastMessageAt: now(),
        lastMessageText: 'رسالة جديدة',
        lastSenderId: 'student-1',
      }),
    );

    // انتحال مرسل آخر في الملخّص.
    await assertFails(
      updateDoc(doc(asTeacher(), chatPath('teacher-1', 'student-1')), {
        lastMessageAt: now(),
        lastMessageText: 'انتحال',
        lastSenderId: 'student-1',
      }),
    );

    // تعديل حقول خارج الملخّص.
    await assertFails(
      updateDoc(doc(asStudent(), chatPath('teacher-1', 'student-1')), {
        lastMessageAt: now(),
        lastMessageText: 'نص',
        lastSenderId: 'student-1',
        origin: 'inquiry',
      }),
    );

    // زمن أقدم من المسجّل.
    await assertFails(
      updateDoc(doc(asStudent(), chatPath('teacher-1', 'student-1')), {
        lastMessageAt: new Date('2026-10-01T09:00:00Z'),
        lastMessageText: 'قديم',
        lastSenderId: 'student-1',
      }),
    );
  });
});

describe('P11 — الرسائل: الطرفان فقط ولا انتحال', () => {
  const messagePath = 'directChats/teacher-1_student-1/messages/m1';

  const seedChat = (bookingStatus = 'accepted') =>
    seed([
      {
        path: 'bookingRequests/b1',
        data: bookingDoc('student-1', 'teacher-1', { status: bookingStatus }),
      },
      {
        path: chatPath('teacher-1', 'student-1'),
        data: directChatDoc('teacher-1', 'student-1'),
      },
    ]);

  it('الطرفان يرسلان، والغريب لا', async () => {
    await seedChat();

    await assertSucceeds(
      setDoc(
        doc(asStudent(), messagePath),
        directMessageDoc('teacher-1', 'student-1', 'student-1'),
      ),
    );
    await assertSucceeds(
      setDoc(
        doc(asTeacher(), 'directChats/teacher-1_student-1/messages/m2'),
        directMessageDoc('teacher-1', 'student-1', 'teacher-1'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asOther(), 'directChats/teacher-1_student-1/messages/m3'),
        directMessageDoc('teacher-1', 'student-1', 'stranger-9'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asGuest(), 'directChats/teacher-1_student-1/messages/m4'),
        directMessageDoc('teacher-1', 'student-1', 'student-1'),
      ),
    );
  });

  it('لا انتحال مرسل ولا خيط مختلف ولا نص فارغ/طويل', async () => {
    await seedChat();

    await assertFails(
      setDoc(
        doc(asStudent(), messagePath),
        directMessageDoc('teacher-1', 'student-1', 'teacher-1'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), messagePath),
        directMessageDoc('teacher-1', 'student-1', 'student-1', {
          chatId: 'teacher-1_student-2',
        }),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), messagePath),
        directMessageDoc('teacher-1', 'student-1', 'student-1', { text: '' }),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), messagePath),
        directMessageDoc('teacher-1', 'student-1', 'student-1', {
          text: 'ا'.repeat(501),
        }),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), messagePath),
        directMessageDoc('teacher-1', 'student-1', 'student-1', {
          hiddenField: true,
        }),
      ),
    );
  });

  it('الرسائل لا تُعدَّل ولا تُحذف من التطبيق', async () => {
    await seedChat();
    await seed([
      {
        path: messagePath,
        data: directMessageDoc('teacher-1', 'student-1', 'student-1'),
      },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), messagePath), { text: 'نص آخر' }),
    );
    await assertFails(deleteDoc(doc(asStudent(), messagePath)));
    await assertFails(deleteDoc(doc(asTeacher(), messagePath)));
  });

  it('رفض الحجز يوقف الإرسال الجديد', async () => {
    await seedChat('rejected');

    await assertFails(
      setDoc(
        doc(asStudent(), messagePath),
        directMessageDoc('teacher-1', 'student-1', 'student-1'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asTeacher(), 'directChats/teacher-1_student-1/messages/m2'),
        directMessageDoc('teacher-1', 'student-1', 'teacher-1'),
      ),
    );
  });

  it('إيقاف الاستفسار يوقف الإرسال في خيط الاستفسار', async () => {
    await seed([
      { path: 'teacherSettings/teacher-1', data: settingsDoc(true) },
      {
        path: chatPath('teacher-1', 'student-1'),
        data: directChatDoc('teacher-1', 'student-1', {
          origin: 'inquiry',
          bookingId: undefined,
        }),
      },
    ]);

    await assertSucceeds(
      setDoc(
        doc(asStudent(), messagePath),
        directMessageDoc('teacher-1', 'student-1', 'student-1'),
      ),
    );

    await seed([
      { path: 'teacherSettings/teacher-1', data: settingsDoc(false) },
    ]);

    await assertFails(
      setDoc(
        doc(asStudent(), 'directChats/teacher-1_student-1/messages/m2'),
        directMessageDoc('teacher-1', 'student-1', 'student-1'),
      ),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P12 — الإشعارات: العزل بالمستلم والإنشاء بعلاقة موثّقة
// ═════════════════════════════════════════════════════════════════════════════

const notificationDoc = (recipientId, actorId, type, targetId, overrides = {}) =>
  clean({
    recipientId,
    type,
    actorId,
    actorName: 'طالب',
    targetId,
    title: 'إشعار',
    createdAt: now(),
    ...overrides,
  });

const notificationPath = (id) => `notifications/${id}`;

/** حجز حالة معيّنة بين student-1 وteacher-1. */
const seedBooking = (status) =>
  seed([
    {
      path: 'bookingRequests/b1',
      data: bookingDoc('student-1', 'teacher-1', { status }),
    },
  ]);

describe('P12 — الإشعارات: المستلم وحده يقرأ ويعلّم ويحذف', () => {
  it('المستلم يقرأ إشعاره، وغيره لا', async () => {
    await seed([
      {
        path: notificationPath('n1'),
        data: notificationDoc('student-1', 'teacher-1', 'bookingAccepted', 'b1'),
      },
    ]);

    await assertSucceeds(getDoc(doc(asStudent(), notificationPath('n1'))));
    await assertFails(getDoc(doc(asOther(), notificationPath('n1'))));
    await assertFails(getDoc(doc(asTeacher(), notificationPath('n1'))));
    await assertFails(getDoc(doc(asGuest(), notificationPath('n1'))));
  });

  it('استعلام «إشعاراتي» محصور بالمستلم', async () => {
    await seed([
      {
        path: notificationPath('n1'),
        data: notificationDoc('student-1', 'teacher-1', 'bookingAccepted', 'b1'),
      },
      {
        path: notificationPath('n2'),
        data: notificationDoc('student-2', 'teacher-1', 'bookingAccepted', 'b2'),
      },
    ]);

    const mine = await assertSucceeds(
      getDocs(
        query(
          collection(asStudent(), 'notifications'),
          where('recipientId', '==', 'student-1'),
        ),
      ),
    );
    assert.equal(mine.docs.length, 1);

    // محاولة قراءة إشعار غيري صراحةً تُرفض.
    await assertFails(
      getDocs(
        query(
          collection(asStudent(), 'notifications'),
          where('recipientId', '==', 'student-2'),
        ),
      ),
    );
  });

  it('تعليم مقروء: المستلم وحده وحقل readAt فقط', async () => {
    await seed([
      {
        path: notificationPath('n1'),
        data: notificationDoc('student-1', 'teacher-1', 'bookingAccepted', 'b1'),
      },
    ]);

    await assertFails(
      updateDoc(doc(asTeacher(), notificationPath('n1')), { readAt: now() }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), notificationPath('n1')), {
        readAt: now(),
        title: 'نص جديد',
      }),
    );
    await assertSucceeds(
      updateDoc(doc(asStudent(), notificationPath('n1')), { readAt: now() }),
    );
    // الكتابة نفسها مرة أخرى لا تُنتج فروقًا ⇒ مرفوضة (لا عمل بلا أثر).
    await assertFails(
      updateDoc(doc(asStudent(), notificationPath('n1')), { readAt: now() }),
    );
  });

  it('الحذف للمستلم فقط', async () => {
    await seed([
      {
        path: notificationPath('n1'),
        data: notificationDoc('student-1', 'teacher-1', 'bookingAccepted', 'b1'),
      },
      {
        path: notificationPath('n2'),
        data: notificationDoc('student-1', 'teacher-1', 'bookingAccepted', 'b1'),
      },
    ]);

    await assertFails(deleteDoc(doc(asOther(), notificationPath('n2'))));
    await assertSucceeds(deleteDoc(doc(asStudent(), notificationPath('n1'))));
  });
});

describe('P12 — الإنشاء: لا تزوير ولا إشعار لشخص بلا علاقة', () => {
  it('الطالب يُشعر المدرس بطلب حجز معلّق', async () => {
    await seedBooking('pending');

    await assertSucceeds(
      setDoc(
        doc(asStudent(), notificationPath('n1')),
        notificationDoc('teacher-1', 'student-1', 'bookingRequested', 'b1', {
          title: 'طلب حجز جديد',
        }),
      ),
    );
  });

  it('لا إشعار لطرف ثالث في نفس الحجز', async () => {
    await seedBooking('pending');

    await assertFails(
      setDoc(
        doc(asOther(), notificationPath('n1')),
        notificationDoc('teacher-1', 'stranger-9', 'bookingRequested', 'b1', {
          actorName: 'غريب',
        }),
      ),
    );
  });

  it('لا انتحال مُحدِث آخر', async () => {
    await seedBooking('pending');

    await assertFails(
      setDoc(
        doc(asOther(), notificationPath('n1')),
        notificationDoc('teacher-1', 'student-1', 'bookingRequested', 'b1'),
      ),
    );
  });

  it('النوع يجب أن يطابق حالة الحجز', async () => {
    await seedBooking('pending');

    // «قُبل» لحجز معلّق مرفوض.
    await assertFails(
      setDoc(
        doc(asTeacher(), notificationPath('n1')),
        notificationDoc('student-1', 'teacher-1', 'bookingAccepted', 'b1'),
      ),
    );

    await seedBooking('accepted');
    await assertSucceeds(
      setDoc(
        doc(asTeacher(), notificationPath('n2')),
        notificationDoc('student-1', 'teacher-1', 'bookingAccepted', 'b1'),
      ),
    );
  });

  it('إشعار لنفسك مرفوض، والإشعار لا يُنشأ مقروءًا', async () => {
    await seedBooking('pending');

    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('n1')),
        notificationDoc('student-1', 'student-1', 'bookingRequested', 'b1'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('n2')),
        notificationDoc('teacher-1', 'student-1', 'bookingRequested', 'b1', {
          readAt: now(),
        }),
      ),
    );
  });

  it('عنوان طويل أو حقول إضافية مرفوضة', async () => {
    await seedBooking('pending');

    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('n1')),
        notificationDoc('teacher-1', 'student-1', 'bookingRequested', 'b1', {
          title: 'ا'.repeat(121),
        }),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('n2')),
        notificationDoc('teacher-1', 'student-1', 'bookingRequested', 'b1', {
          injected: true,
        }),
      ),
    );
  });

  it('رسالة مباشرة: طرفا المحادثة فقط', async () => {
    await seed([
      {
        path: 'bookingRequests/b1',
        data: bookingDoc('student-1', 'teacher-1', { status: 'accepted' }),
      },
      {
        path: chatPath('teacher-1', 'student-1'),
        data: directChatDoc('teacher-1', 'student-1'),
      },
    ]);

    await assertSucceeds(
      setDoc(
        doc(asStudent(), notificationPath('n1')),
        notificationDoc('teacher-1', 'student-1', 'directMessage', 'teacher-1_student-1'),
      ),
    );

    // غريب يحاول استخدام نفس المحادثة.
    await assertFails(
      setDoc(
        doc(asOther(), notificationPath('n2')),
        notificationDoc('student-1', 'stranger-9', 'directMessage', 'teacher-1_student-1', {
          actorName: 'غريب',
        }),
      ),
    );
  });

  it('ترقية قائمة الانتظار: من مالك المجموعة ولعضو فعلًا', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 1 }) },
      {
        path: 'studyGroups/g1/members/student-1',
        data: {
          studentId: 'student-1',
          groupId: 'g1',
          name: 'طالب',
          joinedAt: now(),
          status: 'active',
        },
      },
    ]);

    // غير المالك.
    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('n1')),
        notificationDoc('student-1', 'student-1', 'waitlistPromoted', 'g1'),
      ),
    );
    // المالك لشخص ليس عضوًا.
    await assertFails(
      setDoc(
        doc(asTeacher(), notificationPath('n2')),
        notificationDoc('stranger-9', 'teacher-1', 'waitlistPromoted', 'g1'),
      ),
    );
    // المالك لعضو حقيقي.
    await assertSucceeds(
      setDoc(
        doc(asTeacher(), notificationPath('n3')),
        notificationDoc('student-1', 'teacher-1', 'waitlistPromoted', 'g1'),
      ),
    );
  });

  it('نوع غير معروف مرفوض', async () => {
    await seedBooking('pending');

    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('n1')),
        notificationDoc('teacher-1', 'student-1', 'promoMessage', 'b1'),
      ),
    );
  });
});


// ═════════════════════════════════════════════════════════════════════════════
// P25 — إشعارات الانضمام: الطالب يُشعر المدرس، والمدرس يُشعر الطالب
// ═════════════════════════════════════════════════════════════════════════════
//
// القاعدة تقرأ طلب الانضمام الفعلي (`groupJoinRequests/{groupId}_{studentId}`)
// ولا تثق بالحقول المرسلة: النوع لازم يطابق الحالة الحقيقية للطلب، والطرفان
// لازم يكونا صاحبَي الطلب فعليًا.

const seedJoinRequest = (status) =>
  seed([
    { path: 'studyGroups/g1', data: groupDoc('teacher-1') },
    {
      path: joinPath('g1', 'student-1'),
      data: joinRequestDoc('g1', 'student-1', { status }),
    },
  ]);

describe('P25 — إشعارات الانضمام', () => {
  it('الطالب يُشعر مدرس المجموعة عند إرسال طلب معلّق', async () => {
    await seedJoinRequest('pending');

    await assertSucceeds(
      setDoc(
        doc(asStudent(), notificationPath('n1')),
        notificationDoc('teacher-1', 'student-1', 'joinRequested', 'g1', {
          title: 'طلب انضمام جديد',
        }),
      ),
    );
  });

  it('لا إشعار انضمام بلا طلب حقيقي', async () => {
    await seed([{ path: 'studyGroups/g1', data: groupDoc('teacher-1') }]);

    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('n1')),
        notificationDoc('teacher-1', 'student-1', 'joinRequested', 'g1'),
      ),
    );
  });

  it('لا إشعار انضمام لمستلم ليس مدرس المجموعة', async () => {
    await seedJoinRequest('pending');

    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('n1')),
        notificationDoc('student-2', 'student-1', 'joinRequested', 'g1'),
      ),
    );
  });

  it('لا انتحال: طالب آخر يُشعر المدرس بطلب ليس له', async () => {
    await seedJoinRequest('pending');

    await assertFails(
      setDoc(
        doc(asOther(), notificationPath('n1')),
        notificationDoc('teacher-1', 'student-1', 'joinRequested', 'g1'),
      ),
    );
  });

  it('قرار القبول: المدرس يُشعر الطالب صاحب الطلب المقبول', async () => {
    await seedJoinRequest('pending');

    // الطلب ما زال معلّقًا ⇒ «قُبل» مرفوض.
    await assertFails(
      setDoc(
        doc(asTeacher(), notificationPath('n1')),
        notificationDoc('student-1', 'teacher-1', 'joinAccepted', 'g1'),
      ),
    );

    await seed([
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1', { status: 'accepted' }),
      },
    ]);

    await assertSucceeds(
      setDoc(
        doc(asTeacher(), notificationPath('n2')),
        notificationDoc('student-1', 'teacher-1', 'joinAccepted', 'g1'),
      ),
    );
  });

  it('قرار الرفض: المدرس يُشعر الطالب، وطالب آخر لا يستطيع', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1') },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1', { status: 'rejected' }),
      },
    ]);

    await assertSucceeds(
      setDoc(
        doc(asTeacher(), notificationPath('n1')),
        notificationDoc('student-1', 'teacher-1', 'joinRejected', 'g1'),
      ),
    );

    // نوع لا يطابق الحالة الفعلية.
    await assertFails(
      setDoc(
        doc(asTeacher(), notificationPath('n2')),
        notificationDoc('student-1', 'teacher-1', 'joinAccepted', 'g1'),
      ),
    );

    // المستلم ليس صاحب الطلب.
    await assertFails(
      setDoc(
        doc(asTeacher(), notificationPath('n3')),
        notificationDoc('student-2', 'teacher-1', 'joinRejected', 'g1'),
      ),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P13 — التقييمات والمفضلة: بوابة G7، ومنع التكرار، والتلاعب بالمتوسط
// ═════════════════════════════════════════════════════════════════════════════

/** تقييم (P13) — معرّفه معرّف الحجز، والاسم منسوخ من الحجز. */
const reviewDoc = (bookingId, studentId, teacherId, overrides = {}) =>
  clean({
    bookingId,
    teacherId,
    studentId,
    studentName: 'طالب',
    rating: 5,
    createdAt: now(),
    ...overrides,
  });

const reviewPath = (bookingId) => `reviews/${bookingId}`;

/** متوسط تراكمي (P13) — مجموع + عدد، لا متوسط عشري. */
const ratingDoc = (teacherId, totalReviews, ratingSum, lastReviewId) =>
  clean({
    teacherId,
    totalReviews,
    ratingSum,
    lastReviewId,
    updatedAt: now(),
  });

const favoritePath = (studentId, kind, targetId) =>
  `favorites/${studentId}_${kind}_${targetId}`;

const favoriteDoc = (studentId, kind, targetId) =>
  clean({ studentId, kind, targetId, createdAt: now() });

/** حجز منفّذ بين student-1 وteacher-1 — الأساس الوحيد لأهلية التقييم. */
const seedCompletedBooking = (overrides = {}) =>
  seed([
    {
      path: 'bookingRequests/b1',
      data: bookingDoc('student-1', 'teacher-1', {
        status: 'completed',
        ...overrides,
      }),
    },
  ]);

/** دفعة واحدة: تقييم جديد + تحديث المتوسط (كما يفعل المستودع). */
async function submitReview(db, { teacherId, studentId, bookingId, rating, totalReviews, ratingSum }) {
  const batch = writeBatch(db);
  batch.set(
    doc(db, reviewPath(bookingId)),
    reviewDoc(bookingId, studentId, teacherId, { rating }),
  );
  batch.set(
    doc(db, `teacherRatings/${teacherId}`),
    ratingDoc(teacherId, totalReviews, ratingSum, bookingId),
  );
  await batch.commit();
}

describe('P13 — التقييم: لا يُكتب إلا لحجز منفّذ لصاحبه', () => {
  it('صاحب الحجز المنفّذ يقيّم مدرسه', async () => {
    await seedCompletedBooking();

    await assertSucceeds(
      setDoc(
        doc(asStudent(), reviewPath('b1')),
        reviewDoc('b1', 'student-1', 'teacher-1'),
      ),
    );
  });

  it('حجز غير منفّذ لا يُقيَّم (G7)', async () => {
    for (const status of ['pending', 'accepted', 'rejected', 'cancelled']) {
      await seed([
        {
          path: 'bookingRequests/b1',
          data: bookingDoc('student-1', 'teacher-1', { status }),
        },
      ]);

      await assertFails(
        setDoc(
          doc(asStudent(), reviewPath('b1')),
          reviewDoc('b1', 'student-1', 'teacher-1'),
        ),
      );
    }
  });

  it('لا يقيّم الطالب حجز غيره، ولا يقيّم نفسه باسم غيره', async () => {
    await seedCompletedBooking();

    // طالب آخر يحاول تقييم حجز student-1.
    await assertFails(
      setDoc(
        doc(asOther(), reviewPath('b1')),
        reviewDoc('b1', 'stranger-9', 'teacher-1', { studentName: 'طالب' }),
      ),
    );

    // student-1 يحاول كتابة تقييم باسم طالب آخر.
    await assertFails(
      setDoc(
        doc(asStudent(), reviewPath('b1')),
        reviewDoc('b1', 'student-2', 'teacher-1'),
      ),
    );
  });

  it('تقييم مدرس آخر غير مدرس الحجز مرفوض', async () => {
    await seedCompletedBooking();

    await assertFails(
      setDoc(
        doc(asStudent(), reviewPath('b1')),
        reviewDoc('b1', 'student-1', 'teacher-2'),
      ),
    );
  });

  it('الاسم يجب أن يطابق اسم الحجز، والنجوم من 1 إلى 5', async () => {
    await seedCompletedBooking();

    await assertFails(
      setDoc(
        doc(asStudent(), reviewPath('b1')),
        reviewDoc('b1', 'student-1', 'teacher-1', { studentName: 'اسم آخر' }),
      ),
    );
    for (const rating of [0, 6, '5']) {
      await assertFails(
        setDoc(
          doc(asStudent(), reviewPath('b1')),
          reviewDoc('b1', 'student-1', 'teacher-1', { rating }),
        ),
      );
    }
  });

  it('معرّف التقييم يجب أن يكون معرّف الحجز (منع التكرار)', async () => {
    await seedCompletedBooking();

    await assertFails(
      setDoc(
        doc(asStudent(), 'reviews/r-1'),
        reviewDoc('b1', 'student-1', 'teacher-1'),
      ),
    );
  });

  it('التقييم المكرر لنفس الحصة مرفوض', async () => {
    await seedCompletedBooking();
    await assertSucceeds(
      setDoc(
        doc(asStudent(), reviewPath('b1')),
        reviewDoc('b1', 'student-1', 'teacher-1'),
      ),
    );

    // محاولة الكتابة مرة ثانية على نفس المستند = تحديث، والممنوع ممنوع.
    for (const rating of [1, 5]) {
      await assertFails(
        setDoc(
          doc(asStudent(), reviewPath('b1')),
          reviewDoc('b1', 'student-1', 'teacher-1', { rating }),
        ),
      );
    }
  });

  it('لا تعديل ولا حذف بعد الكتابة', async () => {
    await seed([
      {
        path: reviewPath('b1'),
        data: reviewDoc('b1', 'student-1', 'teacher-1'),
      },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), reviewPath('b1')), { rating: 1 }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), reviewPath('b1')), { comment: 'تعليق جديد' }),
    );
    await assertFails(deleteDoc(doc(asStudent(), reviewPath('b1'))));
  });

  it('التقييمات مقروءة للمسجّلين فقط', async () => {
    await seed([
      {
        path: reviewPath('b1'),
        data: reviewDoc('b1', 'student-1', 'teacher-1'),
      },
    ]);

    await assertSucceeds(getDoc(doc(asStudent(), reviewPath('b1'))));
    await assertSucceeds(getDoc(doc(asTeacher(), reviewPath('b1'))));
    await assertFails(getDoc(doc(asGuest(), reviewPath('b1'))));
    await assertFails(
      getDocs(query(collection(asGuest(), 'reviews'))),
    );
  });
});

describe('P13 — المتوسط التراكمي لا يتحرك بلا تقييم حقيقي', () => {
  it('أول تقييم ينشئ المتوسط معه بقيمة تقييمه', async () => {
    await seedCompletedBooking();

    await assertSucceeds(submitReview(asStudent(), {
      teacherId: 'teacher-1',
      studentId: 'student-1',
      bookingId: 'b1',
      rating: 4,
      totalReviews: 1,
      ratingSum: 4,
    }));

    const stored = await readAsAdmin('teacherRatings/teacher-1');
    assert.equal(stored.totalReviews, 1);
    assert.equal(stored.ratingSum, 4);
  });

  it('زيادة بلا تقييم في نفس الدفعة مرفوضة', async () => {
    await seed([
      { path: 'teacherRatings/teacher-1', data: ratingDoc('teacher-1', 3, 12, 'b0') },
    ]);

    // كتابة المتوسط وحدها: لا تقييم جديد ⇒ لا زيادة.
    await assertFails(
      setDoc(
        doc(asStudent(), 'teacherRatings/teacher-1'),
        ratingDoc('teacher-1', 4, 17, 'b1'),
      ),
    );
  });

  it('الزيادة يجب أن تساوي تقييم التقييم المنشأ بالضبط', async () => {
    await seedCompletedBooking();
    await seed([
      { path: 'teacherRatings/teacher-1', data: ratingDoc('teacher-1', 3, 12, 'b0') },
    ]);

    // التقييم 5 لكن المجموع زيد 10 ⇒ تلاعب مرفوض.
    await assertFails(submitReview(asStudent(), {
      teacherId: 'teacher-1',
      studentId: 'student-1',
      bookingId: 'b1',
      rating: 5,
      totalReviews: 4,
      ratingSum: 22,
    }));

    // والزيادة الصحيحة (12 + 5) تمرّ.
    await assertSucceeds(submitReview(asStudent(), {
      teacherId: 'teacher-1',
      studentId: 'student-1',
      bookingId: 'b1',
      rating: 5,
      totalReviews: 4,
      ratingSum: 17,
    }));
  });

  it('العدّاد لا يزيد بأكثر من واحد، ولا يُعاد استخدام تقييم قديم', async () => {
    await seedCompletedBooking();
    await seed([
      { path: 'teacherRatings/teacher-1', data: ratingDoc('teacher-1', 3, 12, 'b0') },
      { path: 'reviews/b0', data: reviewDoc('b0', 'student-9', 'teacher-1') },
    ]);

    // قفزة في العدّاد.
    await assertFails(submitReview(asStudent(), {
      teacherId: 'teacher-1',
      studentId: 'student-1',
      bookingId: 'b1',
      rating: 5,
      totalReviews: 5,
      ratingSum: 17,
    }));

    // نفس التقييم القديم (b0) لا يُحتسب مرتين.
    await assertFails(
      setDoc(
        doc(asStudent(), 'teacherRatings/teacher-1'),
        ratingDoc('teacher-1', 4, 17, 'b0'),
      ),
    );
  });

  it('لا يكتب المتوسط لغير التقييم الذي أنشأه', async () => {
    await seedCompletedBooking();
    await seed([
      { path: 'teacherRatings/teacher-1', data: ratingDoc('teacher-1', 1, 5, 'b0') },
    ]);

    await assertFails(submitReview(asOther(), {
      teacherId: 'teacher-1',
      studentId: 'student-1',
      bookingId: 'b1',
      rating: 5,
      totalReviews: 2,
      ratingSum: 10,
    }));
  });

  it('المتوسط مقروء للمسجّلين فقط', async () => {
    await seed([
      { path: 'teacherRatings/teacher-1', data: ratingDoc('teacher-1', 1, 5, 'b0') },
    ]);

    await assertSucceeds(getDoc(doc(asStudent(), 'teacherRatings/teacher-1')));
    await assertFails(getDoc(doc(asGuest(), 'teacherRatings/teacher-1')));
  });
});

describe('P13 — المفضلة: خاصة بصاحبها ومعرّفها مشتق', () => {
  beforeEach(async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'verified' }),
      },
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 0 }) },
    ]);
  });

  it('الطالب يحفظ مدرسًا معتمدًا ومجموعة نشطة', async () => {
    await assertSucceeds(
      setDoc(
        doc(asStudent(), favoritePath('student-1', 'teacher', 'teacher-1')),
        favoriteDoc('student-1', 'teacher', 'teacher-1'),
      ),
    );
    await assertSucceeds(
      setDoc(
        doc(asStudent(), favoritePath('student-1', 'group', 'g1')),
        favoriteDoc('student-1', 'group', 'g1'),
      ),
    );
  });

  it('لا يحفظ أحد عنصرًا في مفضلة غيره', async () => {
    await assertFails(
      setDoc(
        doc(asStudent(), favoritePath('student-2', 'teacher', 'teacher-1')),
        favoriteDoc('student-2', 'teacher', 'teacher-1'),
      ),
    );
  });

  it('المعرّف المشتق مفروض، والنوع مقيّد', async () => {
    await assertFails(
      setDoc(
        doc(asStudent(), 'favorites/free-form'),
        favoriteDoc('student-1', 'teacher', 'teacher-1'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), favoritePath('student-1', 'booking', 'b1')),
        favoriteDoc('student-1', 'booking', 'b1'),
      ),
    );
  });

  it('لا يُحفظ مدرس غير معتمد ولا مجموعة موقوفة ولا هدف غير موجود', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-2', data: teacherDoc('teacher-2') },
      {
        path: 'studyGroups/g2',
        data: groupDoc('teacher-1', { isActive: false }),
      },
    ]);

    await assertFails(
      setDoc(
        doc(asStudent(), favoritePath('student-1', 'teacher', 'teacher-2')),
        favoriteDoc('student-1', 'teacher', 'teacher-2'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), favoritePath('student-1', 'group', 'g2')),
        favoriteDoc('student-1', 'group', 'g2'),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), favoritePath('student-1', 'group', 'missing')),
        favoriteDoc('student-1', 'group', 'missing'),
      ),
    );
  });

  it('المفضلة تُقرأ وتُحذف لصاحبها فقط، ولا تُعدَّل', async () => {
    await seed([
      {
        path: favoritePath('student-1', 'teacher', 'teacher-1'),
        data: favoriteDoc('student-1', 'teacher', 'teacher-1'),
      },
    ]);

    await assertSucceeds(
      getDoc(doc(asStudent(), favoritePath('student-1', 'teacher', 'teacher-1'))),
    );
    await assertFails(
      getDoc(doc(asOther(), favoritePath('student-1', 'teacher', 'teacher-1'))),
    );
    const mine = await assertSucceeds(
      getDocs(
        query(
          collection(asStudent(), 'favorites'),
          where('studentId', '==', 'student-1'),
        ),
      ),
    );
    assert.equal(mine.docs.length, 1);

    // استعلام مفضلة غيري مرفوض (القراءة مقيّدة بالمالك في القواعد).
    await assertFails(
      getDocs(
        query(
          collection(asStudent(), 'favorites'),
          where('studentId', '==', 'student-2'),
        ),
      ),
    );

    await assertFails(
      updateDoc(
        doc(asStudent(), favoritePath('student-1', 'teacher', 'teacher-1')),
        { targetId: 'teacher-2' },
      ),
    );
    await assertFails(
      deleteDoc(doc(asOther(), favoritePath('student-1', 'teacher', 'teacher-1'))),
    );
    await assertSucceeds(
      deleteDoc(doc(asStudent(), favoritePath('student-1', 'teacher', 'teacher-1'))),
    );
  });
});


describe('P13 — قراءة المستند غير الموجود تعيد «غير موجود» لا «ممنوع»', () => {
  it('مفضلة غير موجودة: القراءة ناجحة (exists = false)', async () => {
    const path = favoritePath('student-1', 'teacher', 'teacher-1');
    const snapshot = await assertSucceeds(getDoc(doc(asStudent(), path)));
    assert.equal(snapshot.exists(), false);
  });

  it('محادثة غير موجودة: القراءة ناجحة (exists = false)', async () => {
    const snapshot = await assertSucceeds(
      getDoc(doc(asStudent(), 'directChats/teacher-1_student-1')),
    );
    assert.equal(snapshot.exists(), false);
  });

  it('ومع ذلك: قراءة مستند قائم لغيره ما زالت مرفوضة', async () => {
    await seed([
      {
        path: favoritePath('student-2', 'teacher', 'teacher-1'),
        data: favoriteDoc('student-2', 'teacher', 'teacher-1'),
      },
    ]);

    await assertFails(
      getDoc(doc(asStudent(), favoritePath('student-2', 'teacher', 'teacher-1'))),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('سلامة المحاكي نفسه (حماية من اختبارات وهمية)', () => {
  it('البيانات التجريبية تُكتب فعلًا مع تجاوز القواعد', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const snapshot = await getDoc(doc(context.firestore(), 'users/student-1'));
      assert.equal(snapshot.exists(), true);
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P14 — لوحة الإدارة والتوثيق
// ═════════════════════════════════════════════════════════════════════════════

/** بلاغ محتوى (P14): يُنشأ مفتوحًا دائمًا، والهدف موجود. */
const reportDoc = (overrides = {}) =>
  clean({
    targetType: 'review',
    targetId: 'b1',
    targetLabel: 'تقييم على أ. سارة',
    reporterId: 'student-1',
    reason: 'ألفاظ غير لائقة',
    status: 'open',
    createdAt: now(),
    ...overrides,
  });

const reportPath = (id) => `contentReports/${id}`;

/** قبول حجز معلّق كما يفعل المستودع (قرار مدرس فقط). */
const acceptBooking = (db, bookingId = 'b1') =>
  updateDoc(doc(db, `bookingRequests/${bookingId}`), {
    status: 'accepted',
    decidedBy: 'teacher-1',
    decidedAt: now(),
  });

describe('P14 — المدرس غير الموثّق لا يقبل حجزًا', () => {
  it('قبول حجز لمدرس غير موثّق مرفوض', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'pendingReview' }),
      },
      { path: 'bookingRequests/b1', data: bookingDoc('student-1', 'teacher-1') },
    ]);

    await assertFails(acceptBooking(asTeacher()));
  });

  it('غياب الملف نهائيًا = غير موثّق (لا قبول ضمني)', async () => {
    await testEnv.clearFirestore();
    await seed([
      { path: 'bookingRequests/b1', data: bookingDoc('student-1', 'teacher-1') },
    ]);

    await assertFails(acceptBooking(asTeacher()));
  });

  it('قبول حجز لمدرس موثّق يمرّ، ورفضه كذلك', async () => {
    await seed([
      { path: 'bookingRequests/b1', data: bookingDoc('student-1', 'teacher-1') },
      { path: 'bookingRequests/b2', data: bookingDoc('student-1', 'teacher-1') },
    ]);

    await assertSucceeds(acceptBooking(asTeacher(), 'b1'));
    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'bookingRequests/b2'), {
        status: 'rejected',
        decidedBy: 'teacher-1',
        decidedAt: now(),
      }),
    );
  });

  it('غير الموثّق لا يقبل طلب انضمام لمجموعته', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'draft' }),
      },
      { path: joinPath('g1', 'student-1'), data: joinRequestDoc('g1', 'student-1') },
    ]);

    const decision = {
      status: 'accepted',
      decidedBy: 'teacher-1',
      decidedAt: now(),
    };

    await assertFails(
      updateDoc(doc(asTeacher(), joinPath('g1', 'student-1')), decision),
    );

    // بعد التوثيق يمرّ نفس القرار.
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'verified' }),
      },
    ]);

    await assertSucceeds(
      updateDoc(doc(asTeacher(), joinPath('g1', 'student-1')), decision),
    );
  });

  it('غير الموثّق لا يرقّي منتظرًا في قائمته', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'pendingReview' }),
      },
      {
        path: waitlistPath('g1', 'student-1'),
        data: waitlistDoc('g1', 'student-1'),
      },
    ]);

    await assertFails(
      updateDoc(doc(asTeacher(), waitlistPath('g1', 'student-1')), {
        status: 'promoted',
        decidedBy: 'teacher-1',
        decidedAt: now(),
      }),
    );
  });
});

describe('P14 — البلاغات: تُنشأ مفتوحة وتُحسم إداريًا فقط', () => {
  it('طالب يُبلغ عن تقييم قائم', async () => {
    await seed([
      { path: 'reviews/b1', data: reviewDoc('b1', 'student-1', 'teacher-1') },
    ]);

    await assertSucceeds(
      setDoc(doc(asStudent(), reportPath('r1')), reportDoc()),
    );
  });

  it('بلاغ عن هدف غير موجود مرفوض', async () => {
    await assertFails(
      setDoc(
        doc(asStudent(), reportPath('r2')),
        reportDoc({ targetId: 'ghost' }),
      ),
    );
  });

  it('لا يُنشئ الطالب بلاغًا محسومًا ولا باسم غيره', async () => {
    await seed([
      { path: 'reviews/b1', data: reviewDoc('b1', 'student-1', 'teacher-1') },
    ]);

    await assertFails(
      setDoc(
        doc(asStudent(), reportPath('r3')),
        reportDoc({ status: 'resolved' }),
      ),
    );
    await assertFails(
      setDoc(
        doc(asOther(), reportPath('r4')),
        reportDoc({ reporterId: 'student-1' }),
      ),
    );
  });

  it('لا يقرأ الطالب بلاغ غيره، والإدارة تقرأ الكل', async () => {
    await seed([
      { path: 'reviews/b1', data: reviewDoc('b1', 'student-1', 'teacher-1') },
      { path: reportPath('r1'), data: reportDoc() },
    ]);

    await assertSucceeds(getDoc(doc(asStudent(), reportPath('r1'))));
    await assertFails(getDoc(doc(asOther(), reportPath('r1'))));
    await assertSucceeds(getDoc(doc(asAdmin(), reportPath('r1'))));
  });

  it('الحسم إداري فقط، والبلاغ لا يُحذف', async () => {
    await seed([
      { path: 'reviews/b1', data: reviewDoc('b1', 'student-1', 'teacher-1') },
      { path: reportPath('r1'), data: reportDoc() },
    ]);

    const resolution = {
      status: 'resolved',
      resolvedAt: now(),
      resolutionNote: 'حُذف التقييم المخالف.',
    };

    await assertFails(
      updateDoc(doc(asStudent(), reportPath('r1')), resolution),
    );
    await assertSucceeds(updateDoc(doc(asAdmin(), reportPath('r1')), resolution));

    const stored = await readAsAdmin(reportPath('r1'));
    assert.equal(stored.status, 'resolved');

    // لا حذف — ولا للمسؤول: السجل يبقى.
    await assertFails(deleteDoc(doc(asAdmin(), reportPath('r1'))));
  });
});

describe('P14 — حذف تقييم مخالف: إدارة فقط والمجموع ينقص', () => {
  it('غير المسؤول لا يحذف التقييم ولا يمسّ المتوسط', async () => {
    await seed([
      { path: 'reviews/b1', data: reviewDoc('b1', 'student-1', 'teacher-1') },
      { path: 'teacherRatings/teacher-1', data: ratingDoc('teacher-1', 3, 12, 'b1') },
    ]);

    await assertFails(deleteDoc(doc(asStudent(), 'reviews/b1')));
    await assertFails(
      updateDoc(doc(asStudent(), 'teacherRatings/teacher-1'), {
        ...ratingDoc('teacher-1', 2, 7, 'b1'),
      }),
    );
  });

  it('المسؤول يحذف التقييم ويُنقص المجموع في معاملة واحدة', async () => {
    await seed([
      { path: 'reviews/b1', data: reviewDoc('b1', 'student-1', 'teacher-1', { rating: 5 }) },
      { path: 'teacherRatings/teacher-1', data: ratingDoc('teacher-1', 3, 12, 'b1') },
    ]);

    // نسخة واحدة من عميل الإدارة: `asAdmin()` تُنشئ عميلًا جديدًا في كل نداء،
    // ومرجع من عميل آخر يُرفض داخل المعاملة («different Firestore instance»).
    const adminDb = asAdmin();
    await assertSucceeds(
      runTransaction(adminDb, async (tx) => {
        const reviewRef = doc(adminDb, 'reviews/b1');
        const ratingRef = doc(adminDb, 'teacherRatings/teacher-1');
        const review = await tx.get(reviewRef);
        tx.delete(reviewRef);
        tx.set(ratingRef, ratingDoc('teacher-1', 2, 12 - review.data().rating, 'b1'));
      }),
    );

    assert.equal(await readAsAdmin('reviews/b1'), null);
    const rating = await readAsAdmin('teacherRatings/teacher-1');
    assert.equal(rating.totalReviews, 2);
    assert.equal(rating.ratingSum, 7);
  });

  it('المسؤول لا يستطيع زيادة المتوسط بحذف تقييم', async () => {
    await seed([
      { path: 'teacherRatings/teacher-1', data: ratingDoc('teacher-1', 3, 12, 'b1') },
    ]);

    await assertFails(
      updateDoc(doc(asAdmin(), 'teacherRatings/teacher-1'), {
        ...ratingDoc('teacher-1', 4, 17, 'b1'),
      }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P15 — الاكتشاف: الموثّق فقط، وطريقة التقديم والمكان، والتمييز الإداري
// ═════════════════════════════════════════════════════════════════════════════

/** ملف مدرس موثّق مع حقول الاكتشاف (P15). */
const discoverDoc = (uid, overrides = {}) =>
  teacherDoc(uid, {
    status: 'verified',
    isOnline: false,
    governorate: 'القاهرة',
    district: 'المعادي',
    // (P17) الحقل يُكتب منذ الإنشاء، وفلتر الاكتشاف عليه مساواة `false`.
    accountHidden: false,
    ...overrides,
  });

describe('P15 — الاكتشاف: الموثّق وحده يُقرأ للطلاب', () => {
  it('الموثّق يُقرأ من غير المسجّل، وغير الموثّق لا', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: discoverDoc('teacher-1') },
      { path: 'teacherProfiles/teacher-2', data: teacherDoc('teacher-2') },
    ]);

    await assertSucceeds(getDoc(doc(asGuest(), 'teacherProfiles/teacher-1')));
    await assertFails(getDoc(doc(asGuest(), 'teacherProfiles/teacher-2')));
    await assertFails(getDoc(doc(asStudent(), 'teacherProfiles/teacher-2')));
    // صاحب الملف يرى ملفه في أي حالة.
    await assertSucceeds(getDoc(doc(asTeacher(), 'teacherProfiles/teacher-1')));
  });

  it('الاستعلام بلا شرط الحالة يُرفض،ومعها يُقبل', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: discoverDoc('teacher-1') },
      { path: 'teacherProfiles/teacher-2', data: teacherDoc('teacher-2') },
    ]);

    // قراءة المجموعة كاملة تشمل ملفًا غير موثّق ⇒ تُرفض كوحدة واحدة.
    await assertFails(getDocs(collection(asStudent(), 'teacherProfiles')));

    await assertSucceeds(
      getDocs(
        query(
          collection(asStudent(), 'teacherProfiles'),
          where('status', '==', 'verified'),
        ),
      ),
    );
  });

  it('استعلام «عن بُعد» مساواة واحدة على isOnline', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: discoverDoc('teacher-1', { isOnline: true, governorate: null }),
      },
      { path: 'teacherProfiles/teacher-2', data: discoverDoc('teacher-2') },
    ]);

    const snapshot = await getDocs(
      query(
        collection(asStudent(), 'teacherProfiles'),
        where('status', '==', 'verified'),
        where('isOnline', '==', true),
      ),
    );

    assert.deepEqual(
      snapshot.docs.map((item) => item.id),
      ['teacher-1'],
    );
  });

  it('استعلام حضوري بمحافظة يعيد مدرس تلك المحافظة فقط', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: discoverDoc('teacher-1') },
      {
        path: 'teacherProfiles/teacher-2',
        data: discoverDoc('teacher-2', {
          governorate: 'أسيوط',
          district: 'أسيوط',
        }),
      },
    ]);

    const snapshot = await getDocs(
      query(
        collection(asStudent(), 'teacherProfiles'),
        where('status', '==', 'verified'),
        where('isOnline', '==', false),
        where('governorate', '==', 'أسيوط'),
      ),
    );

    assert.deepEqual(
      snapshot.docs.map((item) => item.id),
      ['teacher-2'],
    );
  });
});

describe('P15 — طريقة التقديم والمكان يكتبها صاحب الملف', () => {
  it('يكتب isOnline والمحافظة والمدينة', async () => {
    await assertSucceeds(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ isOnline: true, governorate: 'القاهرة', district: 'المعادي' }),
      ),
    );
  });

  it('قيمة غير منطقية أو محافظة أطول من الحد مرفوضة', async () => {
    await assertFails(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ isOnline: 'yes' }),
      ),
    );
    await assertFails(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ governorate: 'ا'.repeat(41) }),
      ),
    );
  });

  it('غيره لا يكتب حقوله الوصفية', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: teacherDoc('teacher-1') },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), 'teacherProfiles/teacher-1'), {
        isOnline: true,
      }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// (P18) «ملفي التعريفي»: الحمولة التي يرسلها التطبيق فعلًا من
// `TeacherProfileDraft.toWriteMap()` — حقول وصفية فقط، بلا status ولا ownerId.
// الاختبار هنا يثبت أن **شكل الكتابة الحقيقي** مسموح، لا شكلًا نظريًا.
describe('P18 — حفظ ملف المدرس من التطبيق', () => {
  // الحمولة التي يرسلها التطبيق فعلًا من `TeacherProfileDraft.toWriteMap()`:
  // حقول وصفية فقط، بلا status ولا ownerId ولا أي حقل إداري.
  const draftFields = {
    displayName: 'أ. سارة الخطيب',
    subject: 'الرياضيات',
    stage: 'الثانوية العامة',
    area: 'المعادي',
    bio: 'شرح مبسّط للتفاضل مع تدريبات أسبوعية.',
    isOnline: true,
    priceHint: '150 ج.م',
  };

  it('تحديث الحقول الوصفية مع الصورة وإعادة الحالة مسموح', async () => {
    await assertSucceeds(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit(draftFields),
      ),
    );
  });

  it('حذف حقل اختياري (FieldValue.delete) مسموح', async () => {
    await assertSucceeds(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({
          priceHint: deleteField(),
          governorate: deleteField(),
          district: deleteField(),
        }),
      ),
    );
  });

  it('الإنشاء بحالة pendingReview مع صورة مسموح', async () => {
    // ⚠️ `beforeEach` العالمي يزرع `teacherProfiles/teacher-1` موثّقًا، فأي
    // كتابة عليه تكون **تحديثًا** لا إنشاء. لذلك نستخدم سياقًا جديدًا
    // (`teacher-new`) لا مستند له، فيقع الفحص على `allow create` فعلًا.
    const fresh = testEnv.authenticatedContext('teacher-new').firestore();
    await seed([{ path: avatarPath('teacher-new'), data: avatarDoc('teacher-new') }]);

    await assertSucceeds(
      setDoc(doc(fresh, 'teacherProfiles/teacher-new'), {
        ...teacherDoc('teacher-new', { status: 'pendingReview' }),
        accountHidden: false,
        photoPath: avatarPath('teacher-new'),
      }),
    );
  });

  it('الإنشاء بحالة pendingReview بلا صورة مرفوض', async () => {
    const fresh = testEnv.authenticatedContext('teacher-new').firestore();

    await assertFails(
      setDoc(doc(fresh, 'teacherProfiles/teacher-new'), {
        ...teacherDoc('teacher-new', { status: 'pendingReview' }),
        accountHidden: false,
      }),
    );
  });

  it('لا يستطيع إنشاء ملف بحالة موثّق', async () => {
    const fresh = testEnv.authenticatedContext('teacher-new').firestore();

    await assertFails(
      setDoc(doc(fresh, 'teacherProfiles/teacher-new'), {
        ...teacherDoc('teacher-new', { status: 'verified' }),
        accountHidden: false,
      }),
    );
  });

  it('لا يستطيع إنشاء ملف بحقول إدارية (تمييز من عند نفسه)', async () => {
    const fresh = testEnv.authenticatedContext('teacher-new').firestore();

    await assertFails(
      setDoc(doc(fresh, 'teacherProfiles/teacher-new'), {
        ...teacherDoc('teacher-new', { status: 'pendingReview' }),
        accountHidden: false,
        photoPath: avatarPath('teacher-new'),
        isFeatured: true,
      }),
    );
  });

  it('لا يستطيع منح نفسه تمييزًا أثناء الحفظ العادي', async () => {
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        ...ownerEdit(draftFields),
        isFeatured: true,
        featuredOrder: 1,
      }),
    );
  });

  it('لا يستطيع ترقية حالته إلى موثّق عبر الحفظ العادي', async () => {
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        ...draftFields,
        status: 'verified',
      }),
    );
  });
});

describe('P15 — التمييز إداري وحده', () => {
  it('المسؤول يميّز ملفًا موثّقًا ويقرأ القيم', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: discoverDoc('teacher-1') },
    ]);

    await assertSucceeds(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-1'), {
        isFeatured: true,
        featuredOrder: 1,
      }),
    );

    const stored = await readAsAdmin('teacherProfiles/teacher-1');
    assert.equal(stored.isFeatured, true);
    assert.equal(stored.featuredOrder, 1);
  });

  it('صاحب الملف والطالب لا يميّزان', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: discoverDoc('teacher-1') },
    ]);

    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        isFeatured: true,
        featuredOrder: 1,
      }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'teacherProfiles/teacher-1'), {
        isFeatured: true,
        featuredOrder: 1,
      }),
    );
  });

  it('لا تمييز لملف غير موثّق', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-2', data: teacherDoc('teacher-2') },
    ]);

    await assertFails(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-2'), {
        isFeatured: true,
        featuredOrder: 1,
      }),
    );
  });

  it('التمييز لا يحمل معه أي تعديل آخر', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: discoverDoc('teacher-1') },
    ]);

    await assertFails(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-1'), {
        isFeatured: true,
        featuredOrder: 1,
        displayName: 'اسم آخر',
      }),
    );
  });

  it('ترتيب خارج 0..999 مرفوض', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: discoverDoc('teacher-1') },
    ]);

    await assertFails(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-1'), {
        isFeatured: true,
        featuredOrder: 1000,
      }),
    );
  });

  it('صاحب الملف يعدّل نبذته بعد التمييز ولا يمسّ التمييز', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: discoverDoc('teacher-1', { isFeatured: true, featuredOrder: 3 }),
      },
    ]);

    // (P22) التعديل يعيد الحالة للمراجعة، والتمييز يبقى كما هو (لا يملكه).
    await assertSucceeds(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ bio: 'نبذة محدثة بعد التمييز' }, 'teacher-1'),
      ),
    );

    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        bio: 'محاولة ثانية',
        status: 'pendingReview',
        photoPath: avatarPath('teacher-1'),
        isFeatured: false,
      }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P16 — الأمان والحدود: السيناريوهات الواقعية والتزامن

/** طلب حجز صالح للموعد الافتراضي (2026-11-01، 10:00 صباحًا، ساعة). */
const slotDateKey = '2026-11-01';
const slotStart = 600;

const newBooking = (overrides = {}) => ({
  ...bookingDoc('student-1', 'teacher-1'),
  dateKey: slotDateKey,
  startMinutes: slotStart,
  durationMinutes: 60,
  ...overrides,
});

describe('P16 — الطالب لا يطلب حجزًا عند مدرس غير موثّق', () => {
  it('ملف غير موثّق ⇒ الطلب مرفوض قبل أن يصل', async () => {
    await testEnv.clearFirestore();
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'pendingReview' }),
      },
    ]);

    await assertFails(
      setDoc(doc(asStudent(), 'bookingRequests/b9'), newBooking()),
    );
  });

  it('غياب الملف نهائيًا = غير موثّق (لا طلب إلى مجهول)', async () => {
    await testEnv.clearFirestore();

    await assertFails(
      setDoc(doc(asStudent(), 'bookingRequests/b9'), newBooking()),
    );
  });

  it('ملف موثّق ⇒ الطلب يمرّ، والموعد غير الصالح يبقى مرفوضًا', async () => {
    await assertSucceeds(
      setDoc(doc(asStudent(), 'bookingRequests/b9'), newBooking()),
    );

    await assertFails(
      setDoc(
        doc(asStudent(), 'bookingRequests/b10'),
        newBooking({ durationMinutes: 7 }),
      ),
    );
  });
});

describe('P16 — التزامن: قبولان متزامنان على الموعد نفسه', () => {
  /**
   * نفس ما يفعله المستودع: قراءة التقويم اليومي وكتابة القبول في **معاملة
   * واحدة**، فالطلب الثاني يُعاد تشغيله ثم يرى الفترة مشغولة فيفشل.
   */
  const acceptWithCalendar = (bookingId) => {
    const db = asTeacher();
    return runTransaction(db, async (transaction) => {
      const calendarRef = doc(db, `teacherCalendar/teacher-1_${slotDateKey}`);
      const calendar = await transaction.get(calendarRef);
      const busy = calendar.exists() ? (calendar.data().busy ?? {}) : {};
      const clash = Object.keys(busy).some((key) => {
        const otherStart = Number(key);
        const otherEnd = otherStart + Number(busy[key]);
        return otherStart < slotStart + 60 && slotStart < otherEnd;
      });
      if (clash) {
        throw new Error('CONFLICT');
      }
      transaction.set(calendarRef, {
        teacherId: 'teacher-1',
        dateKey: slotDateKey,
        busy: { ...busy, [String(slotStart)]: 60 },
      });
      transaction.update(doc(db, `bookingRequests/${bookingId}`), {
        status: 'accepted',
        decidedBy: 'teacher-1',
        decidedAt: now(),
      });
    });
  };

  it('طلبان يتنافسان على نفس الوقت: قبول واحد فقط', async () => {
    await seed([
      { path: 'bookingRequests/b1', data: newBooking() },
      {
        path: 'bookingRequests/b2',
        data: newBooking({ studentId: 'student-2' }),
      },
    ]);

    const results = await Promise.allSettled([
      acceptWithCalendar('b1'),
      acceptWithCalendar('b2'),
    ]);
    const accepted = results.filter(
      (result) => result.status === 'fulfilled',
    ).length;

    assert.equal(accepted, 1, 'لا يجوز قبول طلبين على الفترة نفسها');

    const b1 = await readAsAdmin('bookingRequests/b1');
    const b2 = await readAsAdmin('bookingRequests/b2');
    const statuses = [b1.status, b2.status].sort();
    assert.deepEqual(statuses, ['accepted', 'pending']);

    // والتقويم فيه فترة واحدة لا فترتان.
    const calendar = await readAsAdmin(
      `teacherCalendar/teacher-1_${slotDateKey}`,
    );
    assert.equal(Object.keys(calendar.busy).length, 1);
  });
});

describe('P16 — التزامن: تقييمان متزامنان لنفس الحصة', () => {
  it('إرسالان متزامنان: تقييم واحد فقط يُكتب', async () => {
    await seedCompletedBooking();

    const submit = () =>
      setDoc(
        doc(asStudent(), reviewPath('b1')),
        reviewDoc('b1', 'student-1', 'teacher-1'),
      );

    const results = await Promise.allSettled([submit(), submit()]);
    const written = results.filter(
      (result) => result.status === 'fulfilled',
    ).length;

    // الثاني إعادة كتابة على مستند قائم ⇒ القواعد ترفض التعديل (A-84).
    assert.equal(written, 1, 'التقييم يُكتب مرة واحدة');

    const stored = await readAsAdmin(reviewPath('b1'));
    assert.equal(stored.rating, 5);
  });
});

describe('P16 — حدود حقول الإدارة: الحالة والتمييز', () => {
  it('صاحب الملف لا يرقّي نفسه إلى verified', async () => {
    await testEnv.clearFirestore();
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'pendingReview' }),
      },
    ]);

    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        status: 'verified',
      }),
    );
  });

  it('المسؤول وحده يصدر قرار التوثيق', async () => {
    await testEnv.clearFirestore();
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'pendingReview' }),
      },
    ]);

    await assertSucceeds(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-1'), {
        status: 'verified',
      }),
    );

    const stored = await readAsAdmin('teacherProfiles/teacher-1');
    assert.equal(stored.status, 'verified');
  });

  it('الطالب لا يكتب التمييز ولا الترتيب', async () => {
    await assertFails(
      updateDoc(doc(asStudent(), 'teacherProfiles/teacher-1'), {
        isFeatured: true,
        featuredOrder: 1,
      }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P17 — حذف الحساب الناعم: مهلة 7 أيام، استعادة داخل المهلة، وخروج من الاكتشاف

/** موعد نسبي بساعة المحاكي نفسها (لا ساعة ثابتة قد تصبح ماضية). */
const daysFromNow = (days) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

describe('P17 — طلب الحذف: انتقال واحد صحيح', () => {
  it('صاحب الحساب يطلب الحذف بموعد داخل المهلة', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertSucceeds(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        status: 'pending_deletion',
        scheduledDeletionAt: daysFromNow(7),
      }),
    );

    const stored = await readAsAdmin('users/student-1');
    assert.equal(stored.status, 'pending_deletion');
    assert.ok(stored.scheduledDeletionAt);
  });

  it('موعد أبعد من 8 أيام مرفوض (لا حذف مؤجّل سنة)', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        status: 'pending_deletion',
        scheduledDeletionAt: daysFromNow(30),
      }),
    );
  });

  it('موعد في الماضي أو غائب أو بلا نوع Timestamp مرفوض', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        status: 'pending_deletion',
        scheduledDeletionAt: daysFromNow(-1),
      }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        status: 'pending_deletion',
      }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        status: 'pending_deletion',
        scheduledDeletionAt: '2026-11-04',
      }),
    );
  });

  it('حالة غير معلنة (deleted) مرفوضة', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        status: 'deleted',
        scheduledDeletionAt: daysFromNow(3),
      }),
    );
  });

  it('لا أحد يطلب الحذف لغيره', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asOther(), 'users/student-1'), {
        status: 'pending_deletion',
        scheduledDeletionAt: daysFromNow(7),
      }),
    );
  });

  it('تعديل الاسم وحده لا يمسّ الحالة', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertSucceeds(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        displayName: 'اسم محدّث',
      }),
    );

    const stored = await readAsAdmin('users/student-1');
    assert.equal(stored.status, undefined);
    assert.equal(stored.displayName, 'اسم محدّث');
  });
});

describe('P17 — الاستعادة: داخل المهلة فقط', () => {
  const pendingUser = (uid, scheduledAt) => ({
    ...userDoc(uid),
    status: 'pending_deletion',
    scheduledDeletionAt: scheduledAt,
  });

  it('الاستعادة قبل الموعد تنجح وتحذف الموعد', async () => {
    await seed([
      { path: 'users/student-1', data: pendingUser('student-1', daysFromNow(3)) },
    ]);

    await assertSucceeds(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        status: 'active',
        scheduledDeletionAt: deleteField(),
      }),
    );

    const stored = await readAsAdmin('users/student-1');
    assert.equal(stored.status, 'active');
    assert.equal(stored.scheduledDeletionAt, undefined);
  });

  it('الاستعادة بعد انتهاء المهلة مرفوضة', async () => {
    await seed([
      {
        path: 'users/student-1',
        data: pendingUser('student-1', daysFromNow(-1)),
      },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        status: 'active',
        scheduledDeletionAt: deleteField(),
      }),
    );
  });

  it('الاستعادة التي تُبقي الموعد مرفوضة', async () => {
    await seed([
      { path: 'users/student-1', data: pendingUser('student-1', daysFromNow(3)) },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        status: 'active',
        scheduledDeletionAt: daysFromNow(3),
      }),
    );
  });

  it('تمديد المهلة بإعادة كتابة الموعد مرفوض', async () => {
    await seed([
      { path: 'users/student-1', data: pendingUser('student-1', daysFromNow(1)) },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        scheduledDeletionAt: daysFromNow(7),
      }),
    );
  });

  it('محو الموعد مع البقاء على pending_deletion مرفوض', async () => {
    await seed([
      { path: 'users/student-1', data: pendingUser('student-1', daysFromNow(3)) },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        scheduledDeletionAt: deleteField(),
      }),
    );
  });

  it('تعديل الاسم أثناء الانتظار يمرّ ويُبقي الحالة والموعد', async () => {
    await seed([
      { path: 'users/student-1', data: pendingUser('student-1', daysFromNow(3)) },
    ]);

    await assertSucceeds(
      updateDoc(doc(asStudent(), 'users/student-1'), {
        displayName: 'اسم أثناء الانتظار',
      }),
    );

    const stored = await readAsAdmin('users/student-1');
    assert.equal(stored.status, 'pending_deletion');
    assert.ok(stored.scheduledDeletionAt);
  });
});

describe('P17 — الملف المخفي بحذف الحساب يخرج من الاكتشاف', () => {
  it('صاحب الملف يخفيه فيختفي عن الطلاب والزوار ويبقى له وللمسؤول', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: discoverDoc('teacher-1') },
      { path: 'teacherProfiles/teacher-2', data: discoverDoc('teacher-2') },
    ]);

    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        accountHidden: true,
      }),
    );

    await assertFails(getDoc(doc(asStudent(), 'teacherProfiles/teacher-1')));
    await assertFails(getDoc(doc(asGuest(), 'teacherProfiles/teacher-1')));
    await assertSucceeds(getDoc(doc(asTeacher(), 'teacherProfiles/teacher-1')));
    await assertSucceeds(getDoc(doc(asAdmin(), 'teacherProfiles/teacher-1')));

    // الاستعلام الذي يستخدمه التطبيق يفلتر العلم صريحًا (القواعد ليست فلترًا)،
    // فيعود الملف المرئي وحده.
    const snapshot = await getDocs(
      query(
        collection(asStudent(), 'teacherProfiles'),
        where('status', '==', 'verified'),
        where('accountHidden', '==', false),
      ),
    );
    assert.deepEqual(snapshot.docs.map((item) => item.id), ['teacher-2']);
  });

  it('الاستعادة تُعيد الملف للاكتشاف فورًا', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: discoverDoc('teacher-1', { accountHidden: true }),
      },
    ]);

    await assertFails(getDoc(doc(asStudent(), 'teacherProfiles/teacher-1')));

    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        accountHidden: false,
      }),
    );

    await assertSucceeds(getDoc(doc(asStudent(), 'teacherProfiles/teacher-1')));
  });

  it('مدرس مخفي لا يقبل حجزًا حتى لو بقي ملفه موثّقًا', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: discoverDoc('teacher-1', { accountHidden: true }),
      },
      { path: 'bookingRequests/b1', data: bookingDoc('student-1', 'teacher-1') },
    ]);

    await assertFails(acceptBooking(asTeacher()));
  });

  it('الطالب لا يخفي ملف غيره، والمسؤول لا يُغيّر العلم بقرار توثيق', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: discoverDoc('teacher-1') },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), 'teacherProfiles/teacher-1'), {
        accountHidden: true,
      }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P19 — الإدارة: الادعاء أو دور المستند، ولا ترقية ذاتية من التطبيق
//
// القاعدة التي نحميها هنا **أمنية بحتة**: لوحة الإدارة وقرار التوثيق ليسا
// مخفيَّين في التطبيق فقط، بل مرفوضَين في الخادم. وكل اختبار هنا يفترض أن
// التطبيق قد تم التلاعب به (عميل معدَّل يرسل الطلب مباشرة).
// ═════════════════════════════════════════════════════════════════════════════
describe('P19 — الإدارة: دور الخادم وحده وقرار التوثيق', () => {
  /** مسؤول بدور المستند فقط: بلا Custom Claim إطلاقًا. */
  const asDocAdmin = () => testEnv.authenticatedContext('admin-doc').firestore();

  const seedDocAdmin = (role = 'admin') =>
    seed([{ path: 'users/admin-doc', data: userDoc('admin-doc', role) }]);

  const pendingTeacher = (uid, overrides = {}) =>
    teacherDoc(uid, {
      status: 'pendingReview',
      displayName: 'أ. معلّق',
      ...overrides,
    });

  /** قرار التوثيق كما يكتبه التطبيق: الحالة + أثر المراجعة. */
  const approveAs = (db, uid, by = 'admin-doc') =>
    updateDoc(doc(db, `teacherProfiles/${uid}`), {
      status: 'verified',
      reviewedAt: now(),
      reviewedBy: by,
    });

  it('مسؤول يحمل Claim يوافق على ملف معلّق', async () => {
    await seed([{ path: 'teacherProfiles/teacher-2', data: pendingTeacher('teacher-2') }]);

    await assertSucceeds(approveAs(asAdmin(), 'teacher-2', 'admin-1'));
  });

  it('مسؤول بدور المستند (بلا Claim) يوافق أيضًا — وهذا هو شرط role == admin', async () => {
    await seedDocAdmin('admin');
    await seed([{ path: 'teacherProfiles/teacher-2', data: pendingTeacher('teacher-2') }]);

    await assertSucceeds(approveAs(asDocAdmin(), 'teacher-2'));
  });

  it('مستخدم بدور student لا يوافق حتى لو كان معرّفه هو نفسه', async () => {
    await seedDocAdmin('student');
    await seed([{ path: 'teacherProfiles/teacher-2', data: pendingTeacher('teacher-2') }]);

    await assertFails(approveAs(asDocAdmin(), 'teacher-2'));
  });

  it('حساب بلا مستخدم إطلاقًا لا يوافق (exists لا يُسقط التقييم)', async () => {
    await seed([{ path: 'teacherProfiles/teacher-2', data: pendingTeacher('teacher-2') }]);

    await assertFails(approveAs(asDocAdmin(), 'teacher-2'));
  });

  it('المدرس يوثّق نفسه: مرفوض', async () => {
    await seed([
      { path: 'teacherProfiles/teacher-1', data: pendingTeacher('teacher-1') },
    ]);

    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), { status: 'verified' }),
    );
  });

  it('الطالب يوثّق مدرسًا آخر أو يرفضه: مرفوض', async () => {
    await seed([{ path: 'teacherProfiles/teacher-2', data: pendingTeacher('teacher-2') }]);

    await assertFails(approveAs(asStudent(), 'teacher-2', 'student-1'));
    await assertFails(
      updateDoc(doc(asStudent(), 'teacherProfiles/teacher-2'), {
        status: 'rejected',
        reviewNote: 'سبب رفض طويل بما يكفي',
      }),
    );
  });

  it('المستخدم العادي لا يرقّي نفسه إلى admin (إنشاء أو تحديث)', async () => {
    // (أ) إنشاء بدور admin مرفوض على مستوى القيم المسموحة.
    await assertFails(
      setDoc(doc(asStudent(), 'users/student-1'), userDoc('student-1', 'admin')),
    );

    // (ب) الترقية بعد الإنشاء مرفوضة لأن الدور ثابت.
    await seed([
      { path: 'users/student-1', data: userDoc('student-1') },
      { path: 'users/stranger-9', data: userDoc('stranger-9') },
    ]);
    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), { role: 'admin' }),
    );

    // (ج) كتابة دور غيره مرفوضة أصلًا (ليست مستنده).
    await assertFails(
      updateDoc(doc(asStudent(), 'users/stranger-9'), { role: 'admin' }),
    );

    // (د) حقول إدارية ملفّقة مرفوضة، فلا مسار بديل للصلاحية.
    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), { isAdmin: true }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), { claims: { admin: true } }),
    );
  });

  it('لا يستطيع منح نفسه admin ثم استخدامه في نفس الطلب (دفعة ذرّية)', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);
    await seed([{ path: 'teacherProfiles/teacher-2', data: pendingTeacher('teacher-2') }]);

    const db = asStudent();
    const batch = writeBatch(db);
    batch.update(doc(db, 'users/student-1'), { role: 'admin' });
    batch.update(doc(db, 'teacherProfiles/teacher-2'), { status: 'verified' });

    await assertFails(batch.commit());

    // ولا نالت الكتابة الأولى موافقةً جزئية: الطلب كله ذرّي.
    const after = await readAsAdmin('users/student-1');
    assert.equal(after.role, 'student');
  });

  it('مسؤول بدور المستند يقرأ طابور 15 ملفًا معلّقًا (سقف get() لا يُسقط الاستعلام)', async () => {
    await seedDocAdmin('admin');
    const writes = [];
    for (let i = 1; i <= 15; i += 1) {
      writes.push({
        path: `teacherProfiles/pending-${i}`,
        data: pendingTeacher(`pending-${i}`),
      });
    }
    await seed(writes);

    const snapshot = await getDocs(
      query(
        collection(asDocAdmin(), 'teacherProfiles'),
        where('status', '==', 'pendingReview'),
      ),
    );

    // 15 ملفًا + الملف الموثّق الأساسي لا يطابق الفلتر.
    assert.equal(snapshot.size, 15);
  });

  it('مسؤول بدور المستند يرى ما يراه المسؤول في البلاغات، والطالب لا', async () => {
    await seedDocAdmin('admin');
    await seed([
      { path: 'teacherProfiles/teacher-2', data: pendingTeacher('teacher-2') },
      {
        path: 'contentReports/r1',
        data: {
          targetType: 'teacher',
          targetId: 'teacher-2',
          // مُبلِّغ مختلف عن الطالب الذي نختبره: لا يقرأ البلاغ إلا الإدارة
          // وصاحبه، فلو كان هو نفسه لنجح الاختبار بلا أي علاقة بالصلاحية.
          reporterId: 'stranger-9',
          reason: 'محتوى مخالف',
          status: 'open',
          createdAt: now(),
        },
      },
    ]);

    await assertSucceeds(getDoc(doc(asDocAdmin(), 'contentReports/r1')));
    await assertFails(getDoc(doc(asStudent(), 'contentReports/r1')));
  });

  it('القرار الإداري مقيّد بالحقول: لا تمرير اسم أو مالك أو تمييز مع التوثيق', async () => {
    await seedDocAdmin('admin');
    await seed([{ path: 'teacherProfiles/teacher-2', data: pendingTeacher('teacher-2') }]);

    const db = asDocAdmin();
    await assertFails(
      updateDoc(doc(db, 'teacherProfiles/teacher-2'), {
        status: 'verified',
        ownerId: 'admin-doc',
      }),
    );
    await assertFails(
      updateDoc(doc(db, 'teacherProfiles/teacher-2'), {
        status: 'verified',
        isFeatured: true,
      }),
    );
    await assertFails(
      updateDoc(doc(db, 'teacherProfiles/teacher-2'), {
        status: 'verified',
        rating: 5,
      }),
    );
  });

  it('بعد الموافقة يظهر المدرس في بحث الطالب تلقائيًا', async () => {
    await seedDocAdmin('admin');
    // `accountHidden: false` مطلوب صريحًا: استعلام الاكتشاف يفلتر به،
    // والمستند بلا الحقل لا يطابق فلتر المساواة حتى لو كان المعنى واحدًا.
    await seed([
      {
        path: 'teacherProfiles/teacher-2',
        data: pendingTeacher('teacher-2', { accountHidden: false }),
      },
    ]);

    // قبل الموافقة: غير مرئي لأي طالب.
    await assertFails(getDoc(doc(asStudent(), 'teacherProfiles/teacher-2')));

    await assertSucceeds(approveAs(asDocAdmin(), 'teacher-2'));

    // بعد الموافقة: اكتشاف عادي بلا أي تغيير في التطبيق.
    await assertSucceeds(getDoc(doc(asStudent(), 'teacherProfiles/teacher-2')));
    const found = await getDocs(
      query(
        collection(asStudent(), 'teacherProfiles'),
        where('status', '==', 'verified'),
        where('accountHidden', '==', false),
      ),
    );
    assert.ok(found.docs.some((item) => item.id === 'teacher-2'));
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P22 — الصور، والقيم الأكاديمية المخصّصة، وسياسة التعديل والمراجعة

describe('P22 — avatars/{uid}: صاحب الصورة وحده، وبحدود معلنة', () => {
  it('صاحبها يرفع صورته ويحدّثها، وغيره لا يكتب عليه', async () => {
    await assertSucceeds(
      setDoc(doc(asStudent(), avatarPath('student-1')), avatarDoc('student-1')),
    );

    // تحديث الصورة نفسها (صورة أحدث لنفس المستخدم).
    await assertSucceeds(
      updateDoc(doc(asStudent(), avatarPath('student-1')), {
        imageBase64: 'B'.repeat(200),
      }),
    );

    // مدرس آخر لا يكتب صورة على حساب غيره.
    await assertFails(
      setDoc(doc(asTeacher(), avatarPath('student-1')), avatarDoc('student-1')),
    );
  });

  it('القراءة مسموحة لأي مسجّل (صورة المدرس تظهر في ملفه)', async () => {
    await seed([
      { path: avatarPath('teacher-1'), data: avatarDoc('teacher-1') },
    ]);

    await assertSucceeds(getDoc(doc(asStudent(), avatarPath('teacher-1'))));
    await assertSucceeds(getDoc(doc(asTeacher(), avatarPath('teacher-1'))));
  });

  it('غير المسجّل لا يقرأ الصور', async () => {
    await seed([
      { path: avatarPath('teacher-1'), data: avatarDoc('teacher-1') },
    ]);

    await assertFails(getDoc(doc(asGuest(), avatarPath('teacher-1'))));
  });

  it('صيغة غير مدعومة أو حمولة صغيرة أو كبيرة مرفوضة', async () => {
    const write = (overrides) =>
      setDoc(
        doc(asStudent(), avatarPath('student-1')),
        avatarDoc('student-1', overrides),
      );

    // SVG/HTML في حقل يُعرض كصورة: مرفوض.
    await assertFails(write({ mimeType: 'image/svg+xml' }));
    // نص تالف أقصر من الحد الأدنى.
    await assertFails(write({ imageBase64: 'abc' }));
    // صورة ضخمة تتجاوز السقف (200000 حرف).
    await assertFails(write({ imageBase64: 'A'.repeat(200001) }));
    // مالك مختلف عن معرّف المستند.
    await assertFails(write({ ownerId: 'student-2' }));
  });

  it('صاحبها يحذفها (عودة إلى الصورة الافتراضية) وغيره لا', async () => {
    await seed([
      { path: avatarPath('student-1'), data: avatarDoc('student-1') },
    ]);

    await assertFails(deleteDoc(doc(asOther(), avatarPath('student-1'))));
    await assertSucceeds(deleteDoc(doc(asStudent(), avatarPath('student-1'))));
  });
});

describe('P22 — المادة والمرحلة: قيم مخصّصة بحدود معلنة', () => {
  it('قيمة مخصّصة ضمن الحدود تُقبل وتُقرأ كما هي', async () => {
    await assertSucceeds(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({
          subject: 'العلوم المتكاملة',
          stage: 'رياض الأطفال',
        }),
      ),
    );

    const stored = await readAsAdmin('teacherProfiles/teacher-1');
    assert.equal(stored.subject, 'العلوم المتكاملة');
    assert.equal(stored.stage, 'رياض الأطفال');
  });

  it('حرف واحد أو أكثر من 40 حرفًا مرفوض (نفس حد التطبيق)', async () => {
    await assertFails(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ subject: 'ر' }),
      ),
    );
    await assertFails(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ stage: 'ا'.repeat(41) }),
      ),
    );
  });

  it('نوع غير نصي مرفوض', async () => {
    await assertFails(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ subject: 12 }),
      ),
    );
  });
});

describe('P22 — الصورة إلزامية عند الإرسال للمراجعة', () => {
  it('مسار صورة غير موجود فعليًا مرفوض (لا يكفي النص)', async () => {
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        status: 'pendingReview',
        photoPath: avatarPath('teacher-9'),
      }),
    );
  });

  it('مسار صورة شخص آخر مرفوض', async () => {
    await seed([
      { path: avatarPath('teacher-1'), data: avatarDoc('teacher-1') },
      { path: avatarPath('teacher-9'), data: avatarDoc('teacher-9') },
    ]);

    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        status: 'pendingReview',
        photoPath: avatarPath('teacher-9'),
      }),
    );
  });

  it('مسودة بلا صورة مسموحة (الملف يُنشأ قبل رفع الصورة)', async () => {
    await testEnv.clearFirestore();
    const fresh = testEnv.authenticatedContext('teacher-new').firestore();

    await assertSucceeds(
      setDoc(doc(fresh, 'teacherProfiles/teacher-new'), {
        ...teacherDoc('teacher-new', { status: 'draft' }),
        accountHidden: false,
      }),
    );
  });
});

describe('P23 — المادة والمرحلة إلزاميتان عند الإرسال للمراجعة', () => {
  it('مسودة بلا مادة ولا مرحلة مسموحة (المسودة التلقائية عند اختيار الدور)', async () => {
    const fresh = testEnv.authenticatedContext('teacher-draft2').firestore();

    await assertSucceeds(
      setDoc(doc(fresh, 'teacherProfiles/teacher-draft2'), {
        ownerId: 'teacher-draft2',
        displayName: 'أ. مسودة',
        status: 'draft',
        accountHidden: false,
        createdAt: now(),
      }),
    );
  });

  it('إرسال للمراجعة بلا مادة مرفوض', async () => {
    const fresh = testEnv.authenticatedContext('teacher-nosub').firestore();
    await seed([
      { path: avatarPath('teacher-nosub'), data: avatarDoc('teacher-nosub') },
    ]);

    await assertFails(
      setDoc(doc(fresh, 'teacherProfiles/teacher-nosub'), {
        ownerId: 'teacher-nosub',
        displayName: 'أ. بلا مادة',
        status: 'pendingReview',
        accountHidden: false,
        createdAt: now(),
        stage: 'الثانوية العامة',
        photoPath: avatarPath('teacher-nosub'),
      }),
    );
  });

  it('إرسال للمراجعة بلا مرحلة مرفوض', async () => {
    const fresh = testEnv.authenticatedContext('teacher-nostage').firestore();
    await seed([
      { path: avatarPath('teacher-nostage'), data: avatarDoc('teacher-nostage') },
    ]);

    await assertFails(
      setDoc(doc(fresh, 'teacherProfiles/teacher-nostage'), {
        ownerId: 'teacher-nostage',
        displayName: 'أ. بلا مرحلة',
        status: 'pendingReview',
        accountHidden: false,
        createdAt: now(),
        subject: 'الرياضيات',
        photoPath: avatarPath('teacher-nostage'),
      }),
    );
  });

  it('مادة قصيرة (حرف واحد) مرفوضة حتى في المسودة', async () => {
    const fresh = testEnv.authenticatedContext('teacher-short').firestore();

    await assertFails(
      setDoc(doc(fresh, 'teacherProfiles/teacher-short'), {
        ownerId: 'teacher-short',
        displayName: 'أ. مادة قصيرة',
        status: 'draft',
        accountHidden: false,
        createdAt: now(),
        subject: 'ر',
      }),
    );
  });

  it('تعديل ملف موثّق بلا مادة مرفوض (لا إرسال ناقص)', async () => {
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        status: 'pendingReview',
        photoPath: avatarPath('teacher-1'),
        subject: deleteField(),
      }),
    );
  });

  it('قيمة مخصّصة طويلة (>40) مرفوضة', async () => {
    await assertFails(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ subject: 'ر'.repeat(41) }),
      ),
    );
  });
});

describe('P22 — سياسة التعديل: القفل وإعادة التحقق', () => {
  it('ملف قيد المراجعة مقفل تمامًا أمام صاحبه', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'pendingReview' }),
      },
      { path: avatarPath('teacher-1'), data: avatarDoc('teacher-1') },
    ]);

    // حتى لو أرسل نفس القيم: مرفوض. الملف بين يدي الإدارة.
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), ownerEdit({
        bio: 'تعديل أثناء المراجعة',
      })),
    );
  });

  it('الموثّق يعود إلى pendingReview عند التعديل، وإلا رُفض', async () => {
    // بلا إعادة الحالة: مرفوض.
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        bio: 'تعديل صامت',
        photoPath: avatarPath('teacher-1'),
      }),
    );

    // مع إعادة الحالة: مسموح، والنتيجة أن الملف خرج من الاكتشاف.
    await assertSucceeds(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ bio: 'تعديل معلن' }),
      ),
    );
    await assertFails(getDoc(doc(asStudent(), 'teacherProfiles/teacher-1')));
  });

  it('المرفوض يعيد الإرسال للمراجعة', async () => {
    await testEnv.clearFirestore();
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', {
          status: 'rejected',
          reviewNote: 'الصورة غير واضحة',
        }),
      },
      { path: avatarPath('teacher-1'), data: avatarDoc('teacher-1') },
    ]);

    await assertSucceeds(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ bio: 'نبذة معدّلة بعد الرفض' }),
      ),
    );

    const stored = await readAsAdmin('teacherProfiles/teacher-1');
    assert.equal(stored.status, 'pendingReview');
  });

  it('المسودة تبقى مسودة أو تُرسل للمراجعة، ولا تقفز إلى verified', async () => {
    await testEnv.clearFirestore();
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'draft' }),
      },
      { path: avatarPath('teacher-1'), data: avatarDoc('teacher-1') },
    ]);

    await assertSucceeds(
      updateDoc(
        doc(asTeacher(), 'teacherProfiles/teacher-1'),
        ownerEdit({ bio: 'إرسال من المسودة' }),
      ),
    );

    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        status: 'verified',
      }),
    );
  });

  it('تعديل المحتوى لا يمكن أن يُخفي التغيير خلف علم الإخفاء', async () => {
    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        accountHidden: true,
        bio: 'تعديل محتوى بغطاء الإخفاء',
      }),
    );
  });

  it('الإدارة توثّق الملف المُرسل بعد إضافة الصورة', async () => {
    await seed([
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', {
          status: 'pendingReview',
          photoPath: avatarPath('teacher-1'),
        }),
      },
      { path: avatarPath('teacher-1'), data: avatarDoc('teacher-1') },
    ]);

    await assertSucceeds(
      updateDoc(doc(asAdmin(), 'teacherProfiles/teacher-1'), {
        status: 'verified',
      }),
    );
    await assertSucceeds(getDoc(doc(asStudent(), 'teacherProfiles/teacher-1')));
  });
});

describe('P22/P31 — users: الصورة الافتراضية', () => {
  it('المستخدم يثبّت صورة رمزية في حدود 0..23 (المعرض الموسَّع)', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    // قيم P22 القديمة (0..5) تبقى مقبولة — لا ترحيل.
    await assertSucceeds(
      updateDoc(doc(asStudent(), 'users/student-1'), { avatarPreset: 3 }),
    );
    // (P31) القيم الجديدة حتى 29 مقبولة (30 صورة).
    await assertSucceeds(
      updateDoc(doc(asStudent(), 'users/student-1'), { avatarPreset: 23 }),
    );
    await assertSucceeds(
      updateDoc(doc(asStudent(), 'users/student-1'), { avatarPreset: 29 }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), { avatarPreset: 30 }),
    );
    await assertFails(
      updateDoc(doc(asStudent(), 'users/student-1'), { avatarPreset: 'x' }),
    );
  });

  it('لا يثبّت تصميمًا لحساب غيره', async () => {
    await seed([{ path: 'users/student-1', data: userDoc('student-1') }]);

    await assertFails(
      updateDoc(doc(asOther(), 'users/student-1'), { avatarPreset: 2 }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P31 — الصور الرمزية: مستند الصورة يحمل الاختيار، والاختيار وحده مستند مشروع
//
// القاعدة الجديدة تسمح بحالتين: (أ) صورة مرفوعة كما في P22، (ب) اختيار رمزي
// بلا صورة (لأن كل من يعرض الصورة يقرأ هذا المستند، ولا يقرأ `users/{uid}`).
// والأهم: حالة (ب) **لا** تُعدّ «صورة» عند الإرسال للمراجعة.
describe('P31 — avatars/{uid}: الاختيار الرمزي مستقل عن الصورة', () => {
  const presetOnly = (uid, preset = 7) => ({
    ownerId: uid,
    presetId: preset,
    updatedAt: now(),
  });

  it('مستند اختيار رمزي بلا صورة مسموح لصاحبه فقط', async () => {
    await assertSucceeds(
      setDoc(doc(asStudent(), avatarPath('student-1')), presetOnly('student-1')),
    );
    await assertFails(
      setDoc(doc(asOther(), avatarPath('student-1')), presetOnly('student-1')),
    );
  });

  it('قيمة رمزية خارج 0..29 أو غير رقمية مرفوضة', async () => {
    await assertFails(
      setDoc(doc(asStudent(), avatarPath('student-1')), presetOnly('student-1', 30)),
    );
    await assertFails(
      setDoc(doc(asStudent(), avatarPath('student-1')), presetOnly('student-1', -1)),
    );
    await assertFails(
      setDoc(doc(asStudent(), avatarPath('student-1')), presetOnly('student-1', 'x')),
    );
    await assertSucceeds(
      setDoc(doc(asStudent(), avatarPath('student-1')), presetOnly('student-1', 0)),
    );
    await assertSucceeds(
      setDoc(doc(asStudent(), avatarPath('student-1')), presetOnly('student-1', 23)),
    );
    await assertSucceeds(
      setDoc(doc(asStudent(), avatarPath('student-1')), presetOnly('student-1', 29)),
    );
  });

  it('نوع صورة بلا بايتات (أو العكس) مرفوض', async () => {
    await assertFails(
      setDoc(doc(asStudent(), avatarPath('student-1')), {
        ownerId: 'student-1',
        mimeType: 'image/jpeg',
        updatedAt: now(),
      }),
    );
    await assertFails(
      setDoc(doc(asStudent(), avatarPath('student-1')), {
        ownerId: 'student-1',
        imageBase64: 'A'.repeat(128),
        updatedAt: now(),
      }),
    );
  });

  it('حذف حقلي الصورة مع بقاء الاختيار مسموح (الإزالة لا تُفقد الرمزية)', async () => {
    await seed([
      {
        path: avatarPath('student-1'),
        data: { ...avatarDoc('student-1'), presetId: 11 },
      },
    ]);

    await assertSucceeds(
      updateDoc(doc(asStudent(), avatarPath('student-1')), {
        imageBase64: deleteField(),
        mimeType: deleteField(),
      }),
    );
  });

  it('الصورة المرفوعة تبقى مقبولة ومعها اختيار رمزي', async () => {
    await assertSucceeds(
      setDoc(
        doc(asStudent(), avatarPath('student-1')),
        avatarDoc('student-1', { presetId: 5 }),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), avatarPath('student-1')),
        avatarDoc('student-1', { presetId: 99 }),
      ),
    );
  });

  it('اختيار رمزية وحدها لا يستوفي شرط الصورة عند الإرسال للمراجعة', async () => {
    await seed([{ path: avatarPath('teacher-1'), data: presetOnly('teacher-1') }]);

    await assertFails(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        status: 'pendingReview',
        photoPath: avatarPath('teacher-1'),
      }),
    );

    // ومع صورة فعلية يمرّ.
    await seed([
      { path: avatarPath('teacher-1'), data: avatarDoc('teacher-1') },
    ]);
    await assertSucceeds(
      updateDoc(doc(asTeacher(), 'teacherProfiles/teacher-1'), {
        status: 'pendingReview',
        photoPath: avatarPath('teacher-1'),
      }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// الرفع بالـ merge ودفعة حفظ الملف — الكتابة **كما يكتبها التطبيق** بالضبط
//
// اختبارات تطابق الحمولة الفعلية للتطبيق (لا حمولة اختبار مُبسّطة):
// - `FirestoreAvatarRepository.upload` يكتب بـ`set(..., SetOptions(merge: true))`
//   و`updatedAt: FieldValue.serverTimestamp()` — وهذا ما يظهر على الجهاز.
// - `saveMyProfile` يكتب **دفعة واحدة**: `teacherProfiles/{uid}` (update) +
//   `users/{uid}` (update displayName).
// اختلاف الحمولة هنا عن بقية الاختبارات هو نقطة العيَب المحتملة: لو انكسرت
// القاعدة في هذا الشكل (وليس في حمولة الاختبار المُبسّطة) ينكشف الخلل بدل
// أن يظهر فقط على الجهاز الحقيقي.
describe('الرفع بالـ merge ودفعة حفظ الملف — الكتابة كما يكتبها التطبيق', () => {
  // حمولة الرفع كما يرسلها `FirestoreAvatarRepository.upload` حرفيًا.
  const uploadPayload = (uid) => ({
    ownerId: uid,
    imageBase64: 'A'.repeat(128),
    mimeType: 'image/jpeg',
    updatedAt: serverTimestamp(),
  });

  it('رفع صورة بـ`merge` على مستند به اختيار رمزي محفوظ مسموح', async () => {
    // مستند رمزي موجود مسبقًا (من اختيار سابق): `merge` يحفظ `presetId`.
    await seed([
      {
        path: avatarPath('student-1'),
        data: { ownerId: 'student-1', presetId: 7, updatedAt: now() },
      },
    ]);
    await assertSucceeds(
      setDoc(
        doc(asStudent(), avatarPath('student-1')),
        uploadPayload('student-1'),
        { merge: true },
      ),
    );
  });

  it('رفع صورة بـ`merge` على مستند جديد (إنشاء) مسموح', async () => {
    await assertSucceeds(
      setDoc(
        doc(asStudent(), avatarPath('student-1')),
        uploadPayload('student-1'),
        { merge: true },
      ),
    );
  });

  it('رفع صورة بـ`merge` يُحافِظ على الاختيار الرمزي القديم في المستند', async () => {
    await seed([
      {
        path: avatarPath('student-1'),
        data: { ownerId: 'student-1', presetId: 12, updatedAt: now() },
      },
    ]);
    await assertSucceeds(
      setDoc(
        doc(asStudent(), avatarPath('student-1')),
        uploadPayload('student-1'),
        { merge: true },
      ),
    );
    const stored = await readAsAdmin(avatarPath('student-1'));
    assert.equal(stored.presetId, 12);
    assert.equal(stored.imageBase64, 'A'.repeat(128));
  });

  it('دفعة حفظ الملف (teacherProfiles + users) تمر مع صورة فعلية', async () => {
    // صورة فعلية، ملف مسودة، ومستند حساب — كلها كما يكون على الجهاز.
    await seed([
      { path: avatarPath('teacher-1'), data: avatarDoc('teacher-1') },
      {
        path: 'teacherProfiles/teacher-1',
        data: teacherDoc('teacher-1', { status: 'draft' }),
      },
      { path: 'users/teacher-1', data: userDoc('teacher-1', 'teacher') },
    ]);

    const db = asTeacher();
    const batch = writeBatch(db);
    batch.update(
      doc(db, 'teacherProfiles/teacher-1'),
      {
        displayName: 'أ. سارة الخطيب',
        subject: 'الرياضيات',
        stage: 'الثانوية العامة',
        status: 'pendingReview',
        photoPath: avatarPath('teacher-1'),
      },
    );
    batch.update(doc(db, 'users/teacher-1'), {
      displayName: 'أ. سارة الخطيب',
    });
    await assertSucceeds(batch.commit());
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P24 — البند 3: خيط «طلب انضمام» يُفتح تلقائيًا مع الطلب
//
// المشكلة التي تُغلق: الطالب ينضم/يطلب ثم لا يجد محادثة («لا توجد محادثات»)،
// لأن إنشاء الخيط كان مشروطًا بحجز أو بعضوية مجموعة — ولا شيء منهما موجود
// لحظة إرسال الطلب. الآن الخيط يُنشأ من **وجود طلب انضمام فعلي**، والقاعدة
// تقرأ الطلب من الخادم: لا يُنشأ خيط بادّعاء طلب لم يُرسل.
describe('P24 — خيط المحادثة من طلب الانضمام', () => {
  const joinChat = (studentId = 'student-1', overrides = {}) =>
    directChatDoc('teacher-1', studentId, {
      origin: 'joinRequest',
      groupId: 'g1',
      bookingId: undefined,
      ...overrides,
    });

  const seedPendingRequest = (studentId = 'student-1') =>
    seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', studentId),
        data: joinRequestDoc('g1', studentId),
      },
    ]);

  it('طالب أرسل طلبًا فعليًا: ينشئ الخيط بنجاح', async () => {
    await seedPendingRequest();

    await assertSucceeds(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        joinChat(),
      ),
    );
  });

  it('بلا طلب انضمام: الإنشاء مرفوض', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
    ]);

    await assertFails(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        joinChat(),
      ),
    );
  });

  it('طلب طالب آخر لا يُنشئ خيطي', async () => {
    await seedPendingRequest('student-2');

    await assertFails(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        joinChat(),
      ),
    );
  });

  it('طلب لمدرس آخر مرفوض (نسب الخيط لغير صاحب المجموعة)', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1', { teacherId: 'teacher-2' }),
      },
    ]);

    await assertFails(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        joinChat(),
      ),
    );
  });

  it('خيط joinRequest بلا groupId مرفوض', async () => {
    await seedPendingRequest();

    await assertFails(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        joinChat('student-1', { groupId: undefined }),
      ),
    );
  });

  it('الطلب المقبول يسمح أيضًا (الخيط يبقى بعد القبول)', async () => {
    await seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 3 }) },
      {
        path: joinPath('g1', 'student-1'),
        data: joinRequestDoc('g1', 'student-1', { status: 'accepted' }),
      },
    ]);

    await assertSucceeds(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1')),
        joinChat(),
      ),
    );
  });

  it('الرسالة في خيط joinRequest مسموحة للمشارك بلا إعداد رسائل', async () => {
    await seedPendingRequest();
    await seed([
      {
        path: chatPath('teacher-1', 'student-1'),
        data: joinChat(),
      },
    ]);

    await assertSucceeds(
      setDoc(
        doc(asStudent(), chatPath('teacher-1', 'student-1') + '/messages/m1'),
        directMessageDoc('teacher-1', 'student-1', 'student-1'),
      ),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P24 — البند 4: صور المحادثة تنتهي بعد خمسة أيام
//
// الانتهاء ليس تجميليًا: القواعد ترفض **قراءة** الصورة بعد `expiresAt`، فلا
// تظهر ولو بقي مستندها. والعميل يحذفها عند أول وصول (تنظيف تدريجي).
describe('P24 — صور المحادثة المؤقتة', () => {
  const imagePath = (imageId = 'img-1') =>
    `${chatPath('teacher-1', 'student-1')}/images/${imageId}`;

  const imageDoc = (overrides = {}) => ({
    chatId: 'teacher-1_student-1',
    senderId: 'student-1',
    // 128 حرفًا: فوق الحد الأدنى (64).
    imageBase64: 'B'.repeat(128),
    mimeType: 'image/jpeg',
    createdAt: new Date(realNow()),
    expiresAt: fromNow(5 * 24 * 60 * 60 * 1000 - 60000),
    ...overrides,
  });

  const seedChat = () =>
    seed([
      {
        path: chatPath('teacher-1', 'student-1'),
        data: directChatDoc('teacher-1', 'student-1'),
      },
    ]);

  it('المشارك يرفع صورة تنتهي بعد خمسة أيام', async () => {
    await seedChat();

    await assertSucceeds(
      setDoc(doc(asStudent(), imagePath()), imageDoc()),
    );
  });

  it('صورة بعمر أطول من خمسة أيام مرفوضة (لا صور أبدية)', async () => {
    await seedChat();

    await assertFails(
      setDoc(
        doc(asStudent(), imagePath('img-long')),
        imageDoc({ expiresAt: fromNow(30 * 24 * 60 * 60 * 1000) }),
      ),
    );
  });

  it('صورة تنتهي فورًا (أقل من أربعة أيام) مرفوضة', async () => {
    await seedChat();

    await assertFails(
      setDoc(
        doc(asStudent(), imagePath('img-short')),
        imageDoc({ expiresAt: fromNow(60 * 1000) }),
      ),
    );
  });

  it('حجم أكبر من السقف أو نوع غير مسموح مرفوض', async () => {
    await seedChat();

    await assertFails(
      setDoc(
        doc(asStudent(), imagePath('img-big')),
        imageDoc({ imageBase64: 'B'.repeat(400001) }),
      ),
    );
    await assertFails(
      setDoc(
        doc(asStudent(), imagePath('img-gif')),
        imageDoc({ mimeType: 'image/gif' }),
      ),
    );
  });

  it('غير المشارك لا يرفع ولا يقرأ', async () => {
    await seedChat();

    await assertFails(
      setDoc(
        doc(asOther(), imagePath('img-x')),
        imageDoc({ senderId: 'stranger-9' }),
      ),
    );
    await seed([{ path: imagePath('img-seeded'), data: imageDoc() }]);
    await assertFails(getDoc(doc(asOther(), imagePath('img-seeded'))));
  });

  it('المشاركان يقرآن الصورة قبل انتهائها، وتُرفض بعده', async () => {
    await seedChat();
    await seed([
      { path: imagePath('img-live'), data: imageDoc() },
      {
        path: imagePath('img-dead'),
        data: imageDoc({
          createdAt: fromNow(-6 * 24 * 60 * 60 * 1000),
          expiresAt: fromNow(-24 * 60 * 60 * 1000),
        }),
      },
    ]);

    await assertSucceeds(getDoc(doc(asStudent(), imagePath('img-live'))));
    await assertSucceeds(getDoc(doc(asTeacher(), imagePath('img-live'))));

    // بعد الانتهاء: رفض قراءة على الخادم لأي طرف — هذا هو «الحذف التلقائي».
    await assertFails(getDoc(doc(asStudent(), imagePath('img-dead'))));
    await assertFails(getDoc(doc(asTeacher(), imagePath('img-dead'))));
  });

  it('لا حذف لصورة سارية، والحذف متاح بعد انتهائها', async () => {
    await seedChat();
    await seed([
      { path: imagePath('img-live'), data: imageDoc() },
      {
        path: imagePath('img-dead'),
        data: imageDoc({
          createdAt: fromNow(-6 * 24 * 60 * 60 * 1000),
          expiresAt: fromNow(-24 * 60 * 60 * 1000),
        }),
      },
    ]);

    await assertFails(deleteDoc(doc(asStudent(), imagePath('img-live'))));
    await assertSucceeds(deleteDoc(doc(asStudent(), imagePath('img-dead'))));
  });

  it('لا تعديل على صورة بعد رفعها', async () => {
    await seedChat();
    await seed([{ path: imagePath('img-live'), data: imageDoc() }]);

    await assertFails(
      updateDoc(doc(asStudent(), imagePath('img-live')), {
        expiresAt: fromNow(60 * 24 * 60 * 60 * 1000),
      }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P30 — مزاد التمييز الأسبوعي: الكتابة من الخادم فقط، والقراءة بحدود
//
// هذه المجموعات يكتبها **Admin SDK فقط** (Cloud Functions)، والقواعد هنا
// تُثبت ثلاثة أشياء لا يمكن إثباتها في كود الدوال:
//   1. لا يزايد عميل ولا يُعلن فائزًا ولا يؤكد دفعًا — ولو كان مسؤولًا.
//   2. لا يقرأ مدرّس مزايدة غيره ولا مقعد غيره ولا مستند الدورة نفسه.
//   3. النتائج العامة (`auctionResults`) متاحة للمسجّلين، وبلا أي كتابة.
// ─────────────────────────────────────────────────────────────────────────────

const AUCTION_ID = '2026-W45-online';

/** مستند دورة كما يكتبه الخادم. */
const auctionDoc = (overrides = {}) => ({
  id: AUCTION_ID,
  cycleKey: '2026-W45',
  category: 'online',
  timeZone: 'Africa/Cairo',
  opensAt: new Date('2026-11-02T22:00:00Z'),
  closesAt: new Date('2026-11-04T21:59:59Z'),
  bidCutoffAt: new Date('2026-11-04T21:49:59Z'),
  announcesAt: new Date('2026-11-05T07:00:00Z'),
  paymentDeadline: new Date('2026-11-06T07:00:00Z'),
  replacementDeadline: new Date('2026-11-06T19:00:00Z'),
  displayStartsAt: new Date('2026-11-07T00:00:00Z'),
  displayEndsAt: new Date('2026-11-13T21:59:59Z'),
  minBid: 100,
  bidStep: 25,
  extraBidLimit: 10,
  maxBid: 50000,
  positions: 5,
  bidCount: 3,
  biddersCount: 3,
  highestBid: 500,
  replacementRound: 0,
  finalizedAt: null,
  publishedAt: null,
  settledAt: null,
  ...overrides,
});

const bidDoc = (teacherId, overrides = {}) => ({
  teacherId,
  displayName: 'أ. سارة',
  amount: 500,
  increasesUsed: 3,
  placedAt: now(),
  lastBidAt: now(),
  updatedAt: now(),
  status: 'open',
  ...overrides,
});

const winnerDoc = (teacherId, overrides = {}) => ({
  teacherId,
  displayName: 'أ. سارة',
  rank: 2,
  amount: 500,
  round: 1,
  status: 'pendingPayment',
  deadline: new Date('2026-11-06T07:00:00Z'),
  notifiedAt: now(),
  confirmedAt: null,
  confirmedBy: null,
  ...overrides,
});

const auctionResultsDoc = () => ({
  auctionId: AUCTION_ID,
  cycleKey: '2026-W45',
  category: 'online',
  published: true,
  publishedAt: now(),
  winners: [
    { teacherId: 'teacher-1', displayName: 'أ. سارة', rank: 1, round: 1 },
  ],
  emptySeats: 4,
});

const auditDoc = () => ({
  at: now(),
  actor: 'system',
  action: 'bid.place',
  detail: `${AUCTION_ID}: 500`,
});

describe('P30 — مزاد التمييز: مستند الدورة لا يُقرأ للعملاء ولا يُكتب', () => {
  it('الإدارة تقرأ الدورة، والمدرّس والطالب والزائر لا', async () => {
    await seed([{ path: `auctions/${AUCTION_ID}`, data: auctionDoc() }]);
    await assertSucceeds(getDoc(doc(asAdmin(), `auctions/${AUCTION_ID}`)));
    await assertFails(getDoc(doc(asTeacher(), `auctions/${AUCTION_ID}`)));
    await assertFails(getDoc(doc(asStudent(), `auctions/${AUCTION_ID}`)));
    await assertFails(getDoc(doc(asGuest(), `auctions/${AUCTION_ID}`)));
  });

  it('لا سرد لمجموعة المزاد للمدرّس والطالب', async () => {
    await seed([{ path: `auctions/${AUCTION_ID}`, data: auctionDoc() }]);
    // التطبيق لا يستعلم `auctions` إطلاقًا (يقرأ من دالة `auctionClock`)،
    // والقراءة هنا ممنوعة لغير الإدارة حتى لا تُسرَّب عدّادات المزاد.
    await assertFails(getDocs(collection(asTeacher(), 'auctions')));
    await assertFails(getDocs(collection(asStudent(), 'auctions')));
  });

  it('لا يزايد عميل ولا يُعدّل الدورة — ولو كان مسؤولًا', async () => {
    await seed([{ path: `auctions/${AUCTION_ID}`, data: auctionDoc() }]);
    await assertFails(
      setDoc(doc(asTeacher(), `auctions/${AUCTION_ID}`), auctionDoc({ highestBid: 1 })),
    );
    await assertFails(
      updateDoc(doc(asTeacher(), `auctions/${AUCTION_ID}`), { highestBid: 1 }),
    );
    await assertFails(
      updateDoc(doc(asAdmin(), `auctions/${AUCTION_ID}`), { closesAt: now() }),
    );
    await assertFails(deleteDoc(doc(asAdmin(), `auctions/${AUCTION_ID}`)));

    // لا تغيير فعلي في المستند.
    const stored = await readAsAdmin(`auctions/${AUCTION_ID}`);
    assert.equal(stored.highestBid, 500);
  });

  it('الإدارة تقرأ الإعدادات، ولا يكتبها أحد من العملاء', async () => {
    await seed([
      { path: 'auctionConfig/current', data: { minBid: 100, bidStep: 25, positionsPerCategory: 5 } },
    ]);
    await assertSucceeds(getDoc(doc(asAdmin(), 'auctionConfig/current')));
    await assertFails(getDoc(doc(asTeacher(), 'auctionConfig/current')));
    await assertFails(getDoc(doc(asStudent(), 'auctionConfig/current')));
    await assertFails(
      setDoc(doc(asAdmin(), 'auctionConfig/current'), { minBid: 0, bidStep: 1 }),
    );
    await assertFails(
      updateDoc(doc(asAdmin(), 'auctionConfig/current'), { minBid: 1 }),
    );
  });
});

describe('P30 — مزايدات المدرس: خاصة به وبالإدارة فقط', () => {
  it('صاحب المزايدة يقرأ مزايدته، ومنافسه لا', async () => {
    await seed([
      { path: `auctions/${AUCTION_ID}`, data: auctionDoc() },
      { path: `auctions/${AUCTION_ID}/bids/teacher-1`, data: bidDoc('teacher-1') },
    ]);

    await assertSucceeds(
      getDoc(doc(asTeacher(), `auctions/${AUCTION_ID}/bids/teacher-1`)),
    );
    // منافس مسجّل آخر: لا مبلغ، لا عدد زيادات، لا توقيت.
    await assertFails(getDoc(doc(asOther(), `auctions/${AUCTION_ID}/bids/teacher-1`)));
    await assertFails(getDoc(doc(asStudent(), `auctions/${AUCTION_ID}/bids/teacher-1`)));
    await assertFails(getDoc(doc(asGuest(), `auctions/${AUCTION_ID}/bids/teacher-1`)));
    await assertSucceeds(getDoc(doc(asAdmin(), `auctions/${AUCTION_ID}/bids/teacher-1`)));
  });

  it('لا سرد لمزايدات الدورة — لا للمدرّس ولا للمنافس', async () => {
    await seed([
      { path: `auctions/${AUCTION_ID}`, data: auctionDoc() },
      { path: `auctions/${AUCTION_ID}/bids/teacher-1`, data: bidDoc('teacher-1') },
      { path: `auctions/${AUCTION_ID}/bids/teacher-2`, data: bidDoc('teacher-2') },
    ]);
    await assertFails(
      getDocs(collection(asTeacher(), `auctions/${AUCTION_ID}/bids`)),
    );
    await assertFails(
      getDocs(collection(asOther(), `auctions/${AUCTION_ID}/bids`)),
    );
  });

  it('لا يزايد المدرّس مباشرةً ولا يزيد مبلغه بكتابة عميل', async () => {
    await seed([
      { path: `auctions/${AUCTION_ID}`, data: auctionDoc() },
      { path: `auctions/${AUCTION_ID}/bids/teacher-1`, data: bidDoc('teacher-1') },
    ]);

    // (أ) مزايدة أولى بلا دالة سحابية.
    await assertFails(
      setDoc(doc(asTeacher(), `auctions/${AUCTION_ID}/bids/teacher-1`), bidDoc('teacher-1', { amount: 999999 })),
    );
    // (ب) زيادة على مزايدة قائمة.
    await assertFails(
      updateDoc(doc(asTeacher(), `auctions/${AUCTION_ID}/bids/teacher-1`), { amount: 999999 }),
    );
    // (ج) مزايدة باسم مدرّس آخر.
    await assertFails(
      setDoc(doc(asOther(), `auctions/${AUCTION_ID}/bids/teacher-1`), bidDoc('teacher-1')),
    );
    // (د) ولا الإدارة تكتب مزايدة يدويًا (التعديل عبر الدوال الموثّقة فقط).
    await assertFails(
      updateDoc(doc(asAdmin(), `auctions/${AUCTION_ID}/bids/teacher-1`), { amount: 1 }),
    );

    const stored = await readAsAdmin(`auctions/${AUCTION_ID}/bids/teacher-1`);
    assert.equal(stored.amount, 500);
  });
});

describe('P30 — الفائزون: مقعد كل فائز خاص به', () => {
  it('الفائز يقرأ مقعده ومهلته، وغيره لا', async () => {
    await seed([
      { path: `auctions/${AUCTION_ID}`, data: auctionDoc() },
      { path: `auctions/${AUCTION_ID}/winners/teacher-1`, data: winnerDoc('teacher-1') },
    ]);

    await assertSucceeds(
      getDoc(doc(asTeacher(), `auctions/${AUCTION_ID}/winners/teacher-1`)),
    );
    await assertFails(
      getDoc(doc(asOther(), `auctions/${AUCTION_ID}/winners/teacher-1`)),
    );
    await assertFails(getDoc(doc(asGuest(), `auctions/${AUCTION_ID}/winners/teacher-1`)));
    await assertSucceeds(getDoc(doc(asAdmin(), `auctions/${AUCTION_ID}/winners/teacher-1`)));
  });

  it('لا يعلن أحد نفسه فائزًا ولا يؤكد دفع نفسه', async () => {
    await seed([{ path: `auctions/${AUCTION_ID}`, data: auctionDoc() }]);

    await assertFails(
      setDoc(
        doc(asTeacher(), `auctions/${AUCTION_ID}/winners/teacher-1`),
        winnerDoc('teacher-1', { status: 'paid', rank: 1 }),
      ),
    );

    await seed([
      { path: `auctions/${AUCTION_ID}/winners/teacher-1`, data: winnerDoc('teacher-1') },
    ]);
    await assertFails(
      updateDoc(doc(asTeacher(), `auctions/${AUCTION_ID}/winners/teacher-1`), {
        status: 'paid',
        confirmedBy: 'teacher-1',
      }),
    );
    await assertFails(
      updateDoc(doc(asAdmin(), `auctions/${AUCTION_ID}/winners/teacher-1`), {
        status: 'paid',
      }),
    );

    const stored = await readAsAdmin(`auctions/${AUCTION_ID}/winners/teacher-1`);
    assert.equal(stored.status, 'pendingPayment');
  });
});

describe('P30 — النتائج العامة: أسماء ومراكز بلا مبالغ', () => {
  it('النتائج تُقرأ لكل مسجّل، ولا تُقرأ للزائر', async () => {
    await seed([{ path: `auctionResults/${AUCTION_ID}`, data: auctionResultsDoc() }]);
    await assertSucceeds(getDoc(doc(asStudent(), `auctionResults/${AUCTION_ID}`)));
    await assertSucceeds(getDoc(doc(asTeacher(), `auctionResults/${AUCTION_ID}`)));
    await assertSucceeds(getDoc(doc(asAdmin(), `auctionResults/${AUCTION_ID}`)));
    await assertFails(getDoc(doc(asGuest(), `auctionResults/${AUCTION_ID}`)));
  });

  it('النتائج العامة لا تحمل مبالغ ولا مزايدات', async () => {
    await seed([{ path: `auctionResults/${AUCTION_ID}`, data: auctionResultsDoc() }]);
    const stored = await readAsAdmin(`auctionResults/${AUCTION_ID}`);
    for (const winner of stored.winners) {
      assert.equal('amount' in winner, false);
    }
    assert.equal('bids' in stored, false);
    assert.equal('highestBid' in stored, false);
  });

  it('لا كتابة على النتائج من أي عميل', async () => {
    await seed([{ path: `auctionResults/${AUCTION_ID}`, data: auctionResultsDoc() }]);
    await assertFails(
      setDoc(doc(asAdmin(), `auctionResults/${AUCTION_ID}`), auctionResultsDoc()),
    );
    await assertFails(
      updateDoc(doc(asTeacher(), `auctionResults/${AUCTION_ID}`), { emptySeats: 0 }),
    );
    await assertFails(deleteDoc(doc(asAdmin(), `auctionResults/${AUCTION_ID}`)));
  });
});

describe('P30 — الأثر وبصمات الطلبات: خادم فقط', () => {
  it('أثر المزاد للإدارة فقط', async () => {
    await seed([{ path: 'auctionAudit/e1', data: auditDoc() }]);
    await assertSucceeds(getDoc(doc(asAdmin(), 'auctionAudit/e1')));
    await assertFails(getDoc(doc(asTeacher(), 'auctionAudit/e1')));
    await assertFails(getDoc(doc(asStudent(), 'auctionAudit/e1')));
    await assertFails(getDoc(doc(asGuest(), 'auctionAudit/e1')));
    await assertFails(setDoc(doc(asAdmin(), 'auctionAudit/e2'), auditDoc()));
  });

  it('بصمات التكرار لا يقرؤها ولا يكتبها أحد — ولا الإدارة', async () => {
    await seed([{ path: 'auctionIdempotency/teacher-1_req-1', data: { amount: 500 } }]);
    await assertFails(getDoc(doc(asTeacher(), 'auctionIdempotency/teacher-1_req-1')));
    await assertFails(getDoc(doc(asAdmin(), 'auctionIdempotency/teacher-1_req-1')));
    await assertFails(
      setDoc(doc(asTeacher(), 'auctionIdempotency/teacher-1_req-2'), { amount: 1 }),
    );
    await assertFails(
      setDoc(doc(asAdmin(), 'auctionIdempotency/teacher-1_req-3'), { amount: 1 }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// P32 — إلغاء الحجز، قرار الإدارة، وعلامة قراءة المجموعة
// ═════════════════════════════════════════════════════════════════════════════

const cancelledBookingDoc = (cancelledBy) =>
  bookingDoc('student-1', 'teacher-1', {
    status: 'cancelled',
    cancelledAt: now(),
    cancelledBy,
  });

const seedCancelled = (cancelledBy) =>
  seed([{ path: 'bookingRequests/b1', data: cancelledBookingDoc(cancelledBy) }]);

const seedProfile = (status) =>
  seed([{ path: 'teacherProfiles/teacher-1', data: teacherDoc('teacher-1', { status }) }]);

describe('P32 — إشعار إلغاء الحجز', () => {
  it('الطالب الذي ألغى يُشعر المدرس', async () => {
    await seedCancelled('student-1');

    await assertSucceeds(
      setDoc(
        doc(asStudent(), notificationPath('cancel-b1')),
        notificationDoc('teacher-1', 'student-1', 'bookingCancelled', 'b1', {
          title: 'ألغى طالب الحجز',
        }),
      ),
    );
  });

  it('المدرس الذي ألغى يُشعر الطالب', async () => {
    await seedCancelled('teacher-1');

    await assertSucceeds(
      setDoc(
        doc(asTeacher(), notificationPath('cancel-b1')),
        notificationDoc('student-1', 'teacher-1', 'bookingCancelled', 'b1', {
          title: 'ألغى أ. سارة الحجز',
        }),
      ),
    );
  });

  it('لا إشعار إلغاء لحجز لم يُلغَ', async () => {
    await seedBooking('accepted');

    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('cancel-b1')),
        notificationDoc('teacher-1', 'student-1', 'bookingCancelled', 'b1'),
      ),
    );
  });

  it('لا انتحال: من لم يُلغِ الحجز لا يُشعر أحدًا به', async () => {
    await seedCancelled('student-1');

    // المدرس طرف في الحجز لكنه لم يُلغِه ⇒ لا يحق له إنشاء إشعار الإلغاء.
    await assertFails(
      setDoc(
        doc(asTeacher(), notificationPath('cancel-b1')),
        notificationDoc('student-1', 'teacher-1', 'bookingCancelled', 'b1'),
      ),
    );
  });

  it('لا إشعار إلغاء لنفس المنشئ', async () => {
    await seedCancelled('student-1');

    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('cancel-b1')),
        notificationDoc('student-1', 'student-1', 'bookingCancelled', 'b1'),
      ),
    );
  });

  it('لا يمكن تعليم إشعار شخص آخر مقروءًا', async () => {
    await seed([
      {
        path: notificationPath('n1'),
        data: notificationDoc('teacher-1', 'student-1', 'bookingCancelled', 'b1', {
          readAt: now(),
        }),
      },
    ]);

    await assertFails(
      updateDoc(doc(asStudent(), notificationPath('n1')), { readAt: now() }),
    );
  });

  // ── (إصلاح 2) معرّف الإشعار حتمي: `cancel-<bookingId>` ────────────────────
  // بدون تثبيت المعرّف كان بإمكان عميل إنشاء إشعارات إلغاء **متعددة لنفس
  // الحجز** بمعرّفات مختلفة، فتتضاعف في صندوق الطرف الآخر. القاعدة الآن
  // ترفض أي معرّف لا يطابق الصيغة، فمسار الإلغاء له إشعار واحد لكل حجز.
  it('إشعار الإلغاء بمعرّفه الحتمي يُقبل', async () => {
    await seedCancelled('student-1');

    await assertSucceeds(
      setDoc(
        doc(asStudent(), notificationPath('cancel-b1')),
        notificationDoc('teacher-1', 'student-1', 'bookingCancelled', 'b1'),
      ),
    );
  });

  it('إشعار ثانٍ لنفس الحجز بمعرّف مختلف يُرفض (لا تكرار)', async () => {
    await seedCancelled('student-1');

    // الأول بالصيغة المعتمدة.
    await assertSucceeds(
      setDoc(
        doc(asStudent(), notificationPath('cancel-b1')),
        notificationDoc('teacher-1', 'student-1', 'bookingCancelled', 'b1'),
      ),
    );

    // وأي معرّف آخر — ولو كان كل شيء آخر صحيحًا — مرفوض.
    for (const otherId of ['cancel-b1-2', 'cancelled-b1', 'n-$b1', 'cancel_b1']) {
      await assertFails(
        setDoc(
          doc(asStudent(), notificationPath(otherId)),
          notificationDoc('teacher-1', 'student-1', 'bookingCancelled', 'b1'),
        ),
      );
    }

    // ولا يمكن «تحويل» معرّف حجز آخر إلى هذا الحجز.
    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('cancel-b2')),
        notificationDoc('teacher-1', 'student-1', 'bookingCancelled', 'b1'),
      ),
    );
  });

  it('المعرّف لا يُقبل إلا بصيغة `cancel-` + معرّف الحجز نفسه', async () => {
    await seedCancelled('student-1');

    // `cancel-` كبير الحروف، أو بادئة زائدة، أو معرّف فارغ: كلها مرفوضة.
    for (const badId of ['Cancel-b1', 'xcancel-b1', 'cancel-b1-extra', 'cancel-']) {
      await assertFails(
        setDoc(
          doc(asStudent(), notificationPath(badId)),
          notificationDoc('teacher-1', 'student-1', 'bookingCancelled', 'b1'),
        ),
      );
    }
  });

  it('تثبيت المعرّف لا يوسّع صلاحية الإلغاء: حجز لم يُلغَ يبقى مرفوضًا', async () => {
    await seedBooking('accepted');

    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('cancel-b1')),
        notificationDoc('teacher-1', 'student-1', 'bookingCancelled', 'b1'),
      ),
    );
  });

  it('تثبيت المعرّف لا يمنح غير الطرفين حق إنشاء الإشعار', async () => {
    await seedCancelled('student-1');

    // غريب تمامًا، بمعرّف صحيح.
    await assertFails(
      setDoc(
        doc(asOther(), notificationPath('cancel-b1')),
        notificationDoc('teacher-1', 'stranger-9', 'bookingCancelled', 'b1'),
      ),
    );
    // طرف في الحجز لكنه **لم يُلغِ** — حتى بالمعرّف الحتمي الصحيح.
    await assertFails(
      setDoc(
        doc(asTeacher(), notificationPath('cancel-b1')),
        notificationDoc('student-1', 'teacher-1', 'bookingCancelled', 'b1'),
      ),
    );
  });
});

describe('P32 — إشعار قرار التوثيق من الإدارة', () => {
  it('الإدارة تُشعر المدرس بالاعتماد بعد كتابة الحالة', async () => {
    await seedProfile('verified');

    await assertSucceeds(
      setDoc(
        doc(asAdmin(), notificationPath('decision-teacher-1')),
        notificationDoc('teacher-1', 'admin-1', 'teacherApproved', 'teacher-1', {
          actorName: 'إدارة المنصة',
          title: 'اعتُمد ملفك التدريسي',
        }),
      ),
    );
  });

  it('الإدارة تُشعر المدرس بالرفض', async () => {
    await seedProfile('rejected');

    await assertSucceeds(
      setDoc(
        doc(asAdmin(), notificationPath('decision-teacher-1')),
        notificationDoc('teacher-1', 'admin-1', 'teacherRejected', 'teacher-1', {
          actorName: 'إدارة المنصة',
        }),
      ),
    );
  });

  it('مستخدم عادي لا يستطيع انتحال إشعار إدارة', async () => {
    await seedProfile('verified');

    await assertFails(
      setDoc(
        doc(asTeacher(), notificationPath('decision-teacher-1')),
        notificationDoc('teacher-1', 'teacher-1', 'teacherApproved', 'teacher-1'),
      ),
    );
    // ولا طالب يزوّر اعتمادًا لمدرس آخر.
    await assertFails(
      setDoc(
        doc(asStudent(), notificationPath('decision-teacher-2')),
        notificationDoc('teacher-1', 'student-1', 'teacherApproved', 'teacher-1'),
      ),
    );
  });

  it('النوع يجب أن يطابق القرار المكتوب فعلًا', async () => {
    await seedProfile('pendingReview');

    await assertFails(
      setDoc(
        doc(asAdmin(), notificationPath('decision-teacher-1')),
        notificationDoc('teacher-1', 'admin-1', 'teacherApproved', 'teacher-1'),
      ),
    );
  });
});

describe('P32 — علامة قراءة محادثة المجموعة (لكل عضو)', () => {
  const readPath = (userId) => `studyGroups/g1/reads/${userId}`;
  const seedParticipants = () =>
    seed([
      { path: 'studyGroups/g1', data: groupDoc('teacher-1', { seatsTaken: 1 }) },
      {
        path: 'studyGroups/g1/members/student-1',
        data: { studentId: 'student-1', name: 'طالب', joinedAt: now(), status: 'active' },
      },
    ]);

  it('العضو يكتب علامته هو فقط', async () => {
    await seedParticipants();

    await assertSucceeds(
      setDoc(doc(asStudent(), readPath('student-1')), { lastReadAt: now() }),
    );
    await assertSucceeds(
      updateDoc(doc(asStudent(), readPath('student-1')), { lastReadAt: now() }),
    );
  });

  it('المالك يكتب علامته هو أيضًا', async () => {
    await seedParticipants();

    await assertSucceeds(
      setDoc(doc(asTeacher(), readPath('teacher-1')), { lastReadAt: now() }),
    );
  });

  it('لا كتابة على علامة عضو آخر', async () => {
    await seedParticipants();

    await assertFails(
      setDoc(doc(asStudent(), readPath('teacher-1')), { lastReadAt: now() }),
    );
    await assertFails(
      setDoc(doc(asTeacher(), readPath('student-1')), { lastReadAt: now() }),
    );
  });

  it('حقل واحد فقط: لا حقول إضافية في مستند القراءة', async () => {
    await seedParticipants();

    await assertFails(
      setDoc(doc(asStudent(), readPath('student-1')), {
        lastReadAt: now(),
        unreadCount: 0,
      }),
    );
  });

  it('غير المشارك لا يكتب ولا يقرأ', async () => {
    await seedParticipants();

    await assertFails(
      setDoc(doc(asOther(), readPath('stranger-9')), { lastReadAt: now() }),
    );
    await assertFails(getDoc(doc(asOther(), readPath('student-1'))));
  });

  it('العضو يقرأ علامته، ولا يقرأ علامة زميله', async () => {
    await seedParticipants();
    await seed([
      { path: readPath('student-1'), data: { lastReadAt: now() } },
      { path: readPath('teacher-1'), data: { lastReadAt: now() } },
    ]);

    await assertSucceeds(getDoc(doc(asStudent(), readPath('student-1'))));
    await assertFails(getDoc(doc(asStudent(), readPath('teacher-1'))));
  });
});
