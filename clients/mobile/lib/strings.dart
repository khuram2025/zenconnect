import 'prefs.dart';

/// Text on screen. English is the key; Arabic comes from the table, and text
/// without a translation (such as a server message) stays in English.
String t(String english, [List<Object> values = const []]) {
  var text = prefs.arabic ? arabic[english] ?? english : english;
  for (var i = 0; i < values.length; i++) {
    text = text.replaceAll('{$i}', '${values[i]}');
  }
  return text;
}

/// "4 min", in the chosen language.
String talkTime(int seconds) => seconds < 60
    ? t('{0} sec', [seconds])
    : t('{0} min', [(seconds / 60).round()]);

String dayName(DateTime day, DateTime now) {
  final gap = DateTime.utc(now.year, now.month, now.day)
      .difference(DateTime.utc(day.year, day.month, day.day))
      .inDays;
  if (gap == 0) return t('Today');
  if (gap == 1) return t('Yesterday');
  if (gap > 1 && gap < 7) {
    return t(const [
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
      'Sunday'
    ][day.weekday - 1]);
  }
  final month = t(const [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December'
  ][day.month - 1]);
  return '${day.day} $month${day.year == now.year ? '' : ' ${day.year}'}';
}

const arabic = <String, String>{
  // Set-up
  'Your work phone, in your pocket.': 'هاتف عملك في جيبك.',
  'Scan the set-up code from your ZenConnect account and your extension is ready in seconds.':
      'امسح رمز الإعداد من حسابك في ZenConnect ليصبح رقمك الداخلي جاهزًا خلال ثوانٍ.',
  'Scan set-up code': 'مسح رمز الإعداد',
  'Type the code instead': 'كتابة الرمز يدويًا',
  'Sign in with password': 'تسجيل الدخول بكلمة المرور',
  'Back': 'رجوع',
  'Where is my code?': 'أين أجد الرمز؟',
  'On your computer, open Account, then Mobile app, and select Show set-up code.':
      'على حاسوبك افتح «الحساب» ثم «تطبيق الهاتف» واختر «عرض رمز الإعداد».',
  'Type the 12-character code': 'اكتب الرمز المكوّن من 12 خانة',
  'The camera is blocked': 'الكاميرا محجوبة',
  'Allow camera access in Settings, or type the code instead.':
      'اسمح باستخدام الكاميرا من الإعدادات، أو اكتب الرمز يدويًا.',
  'No camera available': 'لا توجد كاميرا متاحة',
  'Type the code instead. It is shown below the QR code.':
      'اكتب الرمز يدويًا. ستجده أسفل رمز QR.',
  'Open Settings': 'فتح الإعدادات',
  'Torch': 'المصباح',
  'Fit the code inside the frame.': 'ضع الرمز داخل الإطار.',
  'Use a ZenConnect QR code from zcc.zentryc.com.':
      'استخدم رمز QR من zcc.zentryc.com.',
  'Type your set-up code': 'اكتب رمز الإعداد',
  'The 12 characters are shown below the QR code. Each code works once.':
      'ستجد الخانات الـ12 أسفل رمز QR. يعمل كل رمز مرة واحدة.',
  'Set-up code': 'رمز الإعداد',
  'Enter the 12 characters shown below the QR code.':
      'أدخل الخانات الـ12 الظاهرة أسفل رمز QR.',
  'Link this phone': 'ربط هذا الهاتف',
  'Scan the code instead': 'مسح الرمز بالكاميرا',
  'Welcome back': 'مرحبًا بعودتك',
  'Sign in with your work email or extension.':
      'سجّل الدخول ببريد العمل أو الرقم الداخلي.',
  'Work email or extension': 'بريد العمل أو الرقم الداخلي',
  'Company code': 'رمز الشركة',
  'Add company code': 'إضافة رمز الشركة',
  'Password': 'كلمة المرور',
  'Show password': 'إظهار كلمة المرور',
  'Hide password': 'إخفاء كلمة المرور',
  'Authenticator code': 'رمز المصادقة',
  'Enter the 6-digit code from your authenticator app.':
      'أدخل الرمز المكوّن من 6 أرقام من تطبيق المصادقة.',
  'Forgot password?': 'نسيت كلمة المرور؟',
  'Sign in': 'تسجيل الدخول',
  'Connecting…': 'جارٍ الاتصال…',
  'Use a set-up code instead': 'استخدام رمز الإعداد',
  'Enter your sign-in details.': 'أدخل بيانات تسجيل الدخول.',
  'Enter your company code too. Your administrator can tell you what it is.':
      'أدخل رمز الشركة أيضًا. يمكنك الحصول عليه من المسؤول.',
  'Reset password': 'إعادة تعيين كلمة المرور',
  'We send a link to set a new password.':
      'سنرسل رابطًا لتعيين كلمة مرور جديدة.',
  'Work email': 'بريد العمل',
  'Enter your work email.': 'أدخل بريد العمل.',
  'Send reset link': 'إرسال رابط إعادة التعيين',
  'If this account is eligible and mail is set up, check your inbox.':
      'إذا كان الحساب مؤهلًا والبريد مفعّلًا، فتحقق من بريدك الوارد.',
  'Back to sign in': 'العودة إلى تسجيل الدخول',
  // Errors
  'Could not reach ZenConnect. Check your connection and retry.':
      'تعذّر الوصول إلى ZenConnect. تحقق من الاتصال وحاول مجددًا.',
  'Request failed. Please retry.': 'فشل الطلب. حاول مجددًا.',
  'The company, extension or password is not correct':
      'الشركة أو الرقم الداخلي أو كلمة المرور غير صحيحة',
  'The e-mail or password is not correct':
      'البريد الإلكتروني أو كلمة المرور غير صحيحة',
  'Enter the 6-digit code from your authenticator app':
      'أدخل الرمز المكوّن من 6 أرقام من تطبيق المصادقة',
  'Check the code in your authenticator app and try again':
      'تحقق من الرمز في تطبيق المصادقة وحاول مجددًا',
  'This set-up code is wrong, used or out of date. Ask for a new one in the console.':
      'رمز الإعداد خاطئ أو مستخدم أو منتهي الصلاحية. اطلب رمزًا جديدًا.',
  'A company account with an extension is required.':
      'يلزم حساب شركة مرتبط برقم داخلي.',
  'Session ended. Sign in again.': 'انتهت الجلسة. سجّل الدخول مجددًا.',
  'Signed out locally. Revoke this phone in your web account if needed.':
      'تم تسجيل الخروج من هذا الهاتف فقط. ألغِ ربطه من حسابك على الويب عند الحاجة.',
  'Allow microphone access in Settings to make or answer calls.':
      'اسمح باستخدام الميكروفون من الإعدادات لإجراء المكالمات أو الرد عليها.',
  'Your line is offline. Reconnect first.': 'خطك غير متصل. أعد الاتصال أولًا.',
  'Could not start the call.': 'تعذّر بدء المكالمة.',
  'Call failed. Check your line and retry.':
      'فشلت المكالمة. تحقق من خطك وحاول مجددًا.',
  'Unable to answer. Check microphone access.':
      'تعذّر الرد. تحقق من إذن الميكروفون.',
  'Audio output could not be changed.': 'تعذّر تغيير مخرج الصوت.',
  'The line is busy.': 'الخط مشغول.',
  'The call was declined.': 'تم رفض المكالمة.',
  'That number could not be found.': 'لم يتم العثور على هذا الرقم.',
  'No answer.': 'لا يوجد رد.',
  'The call could not be connected.': 'تعذّر توصيل المكالمة.',
  'Open Android Settings, then Apps and ZenConnect.':
      'افتح إعدادات أندرويد ثم التطبيقات ثم ZenConnect.',
  'Allow notifications and microphone access, then turn on background calls.':
      'اسمح بالإشعارات والميكروفون ثم فعّل الرنين عند إغلاق التطبيق.',
  'Check Android permissions and try again.':
      'تحقق من أذونات أندرويد وحاول مجددًا.',
  // Tabs and status
  'Keypad': 'لوحة الأرقام',
  'Recents': 'الأخيرة',
  'Team': 'الفريق',
  'Me': 'حسابي',
  'Ready': 'جاهز',
  'Connecting': 'جارٍ الاتصال',
  'Offline': 'غير متصل',
  'Registration failed': 'فشل تسجيل الخط',
  'Reconnect': 'إعادة الاتصال',
  'Extension {0}': 'الرقم الداخلي {0}',
  'Enter a number': 'أدخل رقمًا',
  'Call': 'اتصال',
  'Call {0}': 'اتصال بـ {0}',
  'Delete digit': 'حذف رقم',
  'Set up ringing when the app is closed': 'إعداد الرنين عند إغلاق التطبيق',
  'Review call permissions': 'مراجعة أذونات المكالمات',
  // Recents
  'All calls': 'كل المكالمات',
  'Missed': 'الفائتة',
  'Today': 'اليوم',
  'Yesterday': 'أمس',
  'Monday': 'الاثنين',
  'Tuesday': 'الثلاثاء',
  'Wednesday': 'الأربعاء',
  'Thursday': 'الخميس',
  'Friday': 'الجمعة',
  'Saturday': 'السبت',
  'Sunday': 'الأحد',
  'January': 'يناير',
  'February': 'فبراير',
  'March': 'مارس',
  'April': 'أبريل',
  'May': 'مايو',
  'June': 'يونيو',
  'July': 'يوليو',
  'August': 'أغسطس',
  'September': 'سبتمبر',
  'October': 'أكتوبر',
  'November': 'نوفمبر',
  'December': 'ديسمبر',
  '{0} sec': '{0} ث',
  '{0} min': '{0} د',
  'Missed call': 'مكالمة فائتة',
  'Missed · {0} calls': 'فائتة · {0} مكالمات',
  'Incoming': 'واردة',
  'Outgoing': 'صادرة',
  'no answer': 'لا رد',
  'busy': 'مشغول',
  'not connected': 'لم تتصل',
  'answered by a colleague': 'رد عليها زميل',
  'Unknown caller': 'متصل مجهول',
  'No calls yet': 'لا توجد مكالمات بعد',
  'No missed calls': 'لا توجد مكالمات فائتة',
  'Calls you make and receive show here.':
      'تظهر هنا المكالمات التي تجريها وتستقبلها.',
  'You are all caught up.': 'لا جديد لديك.',
  // Team
  'Search name or extension': 'ابحث بالاسم أو الرقم الداخلي',
  'Favourites': 'المفضلة',
  'Everyone': 'الجميع',
  'No matching colleagues': 'لا يوجد زملاء مطابقون',
  'Check the spelling or try the extension.':
      'تحقق من الكتابة أو جرّب الرقم الداخلي.',
  'No colleagues yet': 'لا يوجد زملاء بعد',
  'People with an extension in your company show here.':
      'يظهر هنا زملاؤك الذين لديهم رقم داخلي.',
  'Available': 'متاح',
  'On a call': 'في مكالمة',
  'Busy': 'مشغول',
  'Do not disturb': 'عدم الإزعاج',
  'Away': 'بعيد',
  'Add to favourites': 'إضافة إلى المفضلة',
  'Remove from favourites': 'إزالة من المفضلة',
  // Me
  'Line is ready': 'الخط جاهز',
  'Line is offline': 'الخط غير متصل',
  'Ring when the app is closed': 'الرنين عند إغلاق التطبيق',
  'Calls reach you on the lock screen. Uses battery and data.':
      'تصلك المكالمات على شاشة القفل. يستهلك البطارية والبيانات.',
  'Receive calls after leaving the app.':
      'استقبال المكالمات بعد مغادرة التطبيق.',
  'Incoming calls': 'المكالمات الواردة',
  'Keep ZenConnect open to receive calls on iPhone.':
      'أبقِ ZenConnect مفتوحًا لاستقبال المكالمات على iPhone.',
  'Phone permissions': 'أذونات الهاتف',
  'Allow incoming call notifications': 'اسمح بإشعارات المكالمات الواردة',
  'Allow microphone access': 'اسمح باستخدام الميكروفون',
  'Notifications and microphone allowed': 'الإشعارات والميكروفون مسموح بهما',
  'Lock screen': 'شاشة القفل',
  'Full-screen calls allowed': 'المكالمات بملء الشاشة مسموح بها',
  'Allow full-screen alerts to wake the phone':
      'اسمح بالتنبيهات بملء الشاشة لإيقاظ الهاتف',
  'Calls while idle': 'المكالمات أثناء الخمول',
  'Battery optimization is off': 'تحسين البطارية متوقف',
  'Allow unrestricted battery use for calls during deep sleep.':
      'اسمح باستخدام البطارية دون قيود لاستقبال المكالمات أثناء السكون.',
  'Ringtone': 'نغمة الرنين',
  'Zen chime': 'نغمة زن',
  'Classic ring': 'رنين كلاسيكي',
  'Soft bells': 'أجراس هادئة',
  'Silent, vibrate only': 'صامت مع اهتزاز',
  'Language': 'اللغة',
  'Appearance': 'المظهر',
  'Follow the phone': 'حسب الهاتف',
  'Light': 'فاتح',
  'Dark': 'داكن',
  'Test call quality': 'اختبار جودة المكالمة',
  'Check the microphone, speaker and network':
      'فحص الميكروفون والسماعة والشبكة',
  'Last result: {0}': 'آخر نتيجة: {0}',
  'Sign out': 'تسجيل الخروج',
  'Sign out of this phone?': 'تسجيل الخروج من هذا الهاتف؟',
  'You will not receive calls here until you set up the app again.':
      'لن تستقبل المكالمات هنا حتى تعيد إعداد التطبيق.',
  'Cancel': 'إلغاء',
  'Version {0}': 'الإصدار {0}',
  // Calls
  'Incoming call': 'مكالمة واردة',
  'Calling': 'جارٍ الاتصال',
  'Ringing': 'يرن الآن',
  'Connected': 'متصل',
  'On hold': 'قيد الانتظار',
  'Decline': 'رفض',
  'Answer': 'رد',
  'Mute': 'كتم',
  'Speaker': 'السماعة',
  'Hold': 'انتظار',
  'Resume': 'استئناف',
  'Transfer': 'تحويل',
  'End call': 'إنهاء المكالمة',
  'Hide keypad': 'إخفاء اللوحة',
  'Tones sent to the call': 'النغمات المرسلة إلى المكالمة',
  'Press a key to send a tone': 'اضغط مفتاحًا لإرسال نغمة',
  '{0} is on hold': '{0} قيد الانتظار',
  'Transfer to': 'تحويل إلى',
  'Name, extension or number': 'الاسم أو الرقم الداخلي أو رقم الهاتف',
  'Transfer now': 'تحويل الآن',
  'Transferring…': 'جارٍ التحويل…',
  'Talk to {0} first': 'تحدث مع {0} أولًا',
  'Talk to them first': 'تحدث معه أولًا',
  'Choose who should take the call.': 'اختر من سيتولى المكالمة.',
  'Complete transfer': 'إتمام التحويل',
  'Back to {0}': 'العودة إلى {0}',
  'Transferred to {0}': 'تم التحويل إلى {0}',
  'The transfer was not accepted. The call is still here.':
      'لم يُقبل التحويل. المكالمة ما زالت هنا.',
  '{0} ended the call on hold.': 'أنهى {0} المكالمة المنتظرة.',
  // Test call
  'Say a few words. You should hear yourself a moment later.':
      'قل بضع كلمات. يُفترض أن تسمع صوتك بعد لحظة.',
  'Connecting to the echo line': 'جارٍ الاتصال بخط الصدى',
  'Stop test': 'إيقاف الاختبار',
  'Excellent': 'ممتازة',
  'Good': 'جيدة',
  'Fair': 'مقبولة',
  'Poor': 'ضعيفة',
  'Call quality: {0}': 'جودة المكالمة: {0}',
  'Delay': 'التأخير',
  'Unevenness': 'التذبذب',
  'Lost sound': 'الصوت المفقود',
  '{0} ms': '{0} مللي ثانية',
  'Done': 'تم',
  'Estimated from your network. It does not check how loud or clear your voice is.':
      'تقدير مبني على شبكتك، ولا يقيس ارتفاع صوتك أو وضوحه.',
  'The test call carried no sound. Check the microphone permission and your network.':
      'لم تنقل مكالمة الاختبار أي صوت. تحقق من إذن الميكروفون ومن الشبكة.',
};
