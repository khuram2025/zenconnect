"""What was said on Northwind's calls (demo data): transcripts for the Call intelligence screens.

Everything here is made up. A transcript is put together from a frame every call shares (greeting, identity
check, close), the lines of its topic, a few ordinary exchanges for longer calls, and one or two lines that
follow the customer's mood. Each line exists in English and Arabic; an Arabic call stores the Arabic line and
its English translation, like a live call with translation on (migration 107).

Nothing here draws from the seed's random stream: the caller passes a generator made from the call id, so
adding transcripts left every other figure of the company as it was.

Line: (speaker, english, arabic[, tag]). speaker "c" customer, "a" the agent (a person or an AI agent).
Tags mark the lines the quality score quotes as evidence: "need" (the agent confirms what the customer
wants), "fix" (the answer or next step), "care" (acknowledging the customer's situation).
Placeholders: {o} order id, {n} customer's first name, {a} agent's first name, {p} product, {city}, {d} a day.
"""

# ------------------------------------------------------------------------------------------ people's calls

GREETING = [
    ("a", "Thank you for calling Northwind, this is {a}. How can I help you today?",
     "شكراً لاتصالك بنورثويند، معك {a}. كيف أقدر أساعدك اليوم؟", "greet"),
    ("a", "Good day, you've reached Northwind customer care, {a} speaking. What can I do for you?",
     "أهلاً بك في خدمة عملاء نورثويند، معك {a}. تفضل، كيف أخدمك؟", "greet"),
    ("a", "Northwind, {a} speaking. How may I help?",
     "نورثويند، معك {a}. كيف أقدر أساعدك؟", "greet"),
]

VERIFY = [
    [("a", "I can help with that. For security, could you confirm your full name and the order number?",
      "أكيد أساعدك. للتحقق، ممكن تأكد لي الاسم الكامل ورقم الطلب؟", "verify"),
     ("c", "It's {n}, and the order number is {o}.", "الاسم {n}، ورقم الطلب {o}."),
     ("a", "Thank you, {n}. I have your account open now.", "شكراً يا {n}. الحساب مفتوح قدامي الآن.")],
    [("a", "Sure. Before I open the account, can I take your name and the mobile number on the order?",
      "أكيد. قبل ما أفتح الحساب، ممكن الاسم ورقم الجوال المسجل على الطلب؟", "verify"),
     ("c", "{n}. The number is the one I'm calling from.", "{n}، والرقم هو نفسه اللي أتصل منه."),
     ("a", "Perfect, that matches what we have. Thank you.", "ممتاز، مطابق للي عندنا. شكراً لك.")],
]

CLOSING = [
    [("a", "Is there anything else I can help you with today?", "هل في شيء ثاني أقدر أساعدك فيه اليوم؟", "close"),
     ("c", "No, that's everything. Thank you.", "لا، هذا كل شيء. شكراً."),
     ("a", "Thank you for calling Northwind. Have a great day.", "شكراً لاتصالك بنورثويند. يومك سعيد.")],
    [("a", "Anything else I can do for you while we're on the line?", "في أي شيء ثاني أقدر أخدمك فيه وإحنا على الخط؟", "close"),
     ("c", "That's all, thanks for your help.", "بس هذا، شكراً على المساعدة."),
     ("a", "My pleasure. Thanks for choosing Northwind, goodbye.", "العفو. شكراً لاختيارك نورثويند، مع السلامة.")],
]

# Ordinary exchanges that make a long call long. Used in this order after a shuffle.
FILLERS = [
    [("a", "Give me a moment while I pull up the details.", "لحظة من فضلك أفتح التفاصيل."),
     ("c", "Sure, take your time.", "تفضل، خذ وقتك.")],
    [("a", "I can see the order here. It was placed from the mobile app, is that right?", "الطلب ظاهر عندي. تم من تطبيق الجوال، صحيح؟"),
     ("c", "Yes, from the app.", "نعم، من التطبيق.")],
    [("a", "Is the number you're calling from still the best one to reach you on?", "هل الرقم اللي تتصل منه هو أفضل رقم نتواصل معك عليه؟"),
     ("c", "Yes, that's my number.", "نعم، هذا رقمي.")],
    [("c", "Will I get something in writing about this?", "هل راح يوصلني شيء مكتوب عن هذا؟"),
     ("a", "Yes, you'll get an SMS and an e-mail confirmation in the next few minutes.", "نعم، راح توصلك رسالة نصية وبريد تأكيد خلال دقائق.")],
    [("a", "I've added a note to your account so any of my colleagues can see what we agreed.", "أضفت ملاحظة على حسابك عشان أي زميل يشوف اللي اتفقنا عليه."),
     ("c", "Good, thank you.", "ممتاز، شكراً.")],
    [("c", "How long does that usually take?", "كم ياخذ هذا في العادة؟"),
     ("a", "Normally one to two working days, and I'll mark it as a priority.", "في العادة يوم إلى يومين عمل، وراح أحطه كأولوية.")],
    [("a", "Would you like delivery updates on WhatsApp as well?", "تحب توصلك تحديثات التوصيل على واتساب بعد؟"),
     ("c", "Yes please, that would help.", "نعم لو سمحت، هذا يساعدني.")],
    [("a", "Thanks for holding, the system took a moment to load.", "شكراً على الانتظار، النظام أخذ لحظة."),
     ("c", "No problem.", "ما في مشكلة.")],
    [("c", "Can you repeat the last part? The line cut out for a second.", "ممكن تعيد آخر جزء؟ الخط انقطع لثانية."),
     ("a", "Of course. I was saying everything is confirmed on our side.", "أكيد. كنت أقول إن كل شيء مؤكد من جهتنا.")],
    [("a", "Let me double-check the address on file. It's in {city}, correct?", "خلني أتأكد من العنوان المسجل. في {city}، صحيح؟"),
     ("c", "Correct.", "صحيح.")],
]

# Lines that follow the customer's mood, placed just before the fix (negative) or the close (positive).
UPSET = [
    [("c", "Honestly, this is the second time I've had to call about this.", "صراحة هذي ثاني مرة أتصل عن نفس الموضوع."),
     ("a", "I understand, and I'm sorry you had to call again. Let me make sure it is sorted today.",
      "أتفهم هذا وأعتذر إنك اضطريت تتصل مرة ثانية. خلني أتأكد إن الموضوع ينحل اليوم.", "care")],
    [("c", "I'm really not happy with how long this has taken.", "أنا مو راضي أبداً عن طول المدة اللي أخذها الموضوع."),
     ("a", "You're right to be frustrated, and I apologise for the delay. I'll stay with this until it's done.",
      "معك حق تنزعج، وأعتذر عن التأخير. راح أتابع الموضوع لين ينتهي.", "care")],
]
PLEASED = [
    [("c", "That was quick, thank you so much.", "كان سريع، شكراً جزيلاً.")],
    [("c", "Great, I really appreciate the help.", "ممتاز، أقدر مساعدتك كثير.")],
]
CALM = [
    [("a", "I know that's inconvenient, thank you for your patience with us.", "أعرف إن هذا مزعج، وشكراً على صبرك معنا.", "care")],
]

# topic -> lines, and the follow-up the agent promised: (owner, text, due) or None.
TALK = {
    "Damaged item": ([
        ("c", "The {p} from order {o} arrived this morning and the screen is cracked.", "الـ{p} من الطلب {o} وصل الصبح والشاشة مكسورة."),
        ("a", "I'm sorry to hear that. So the item arrived damaged and you'd like it replaced, is that right?",
         "آسف جداً لسماع ذلك. يعني المنتج وصل تالف وتبغى استبداله، صحيح؟", "need"),
        ("c", "Yes, I'd like a replacement, not a refund.", "نعم، أبغى استبدال مو استرداد."),
        ("a", "Could you send a photo of the damage to our WhatsApp number while we're on the line?", "ممكن ترسل صورة للضرر على رقم الواتساب وإحنا على الخط؟"),
        ("c", "Sent it just now.", "أرسلتها الآن."),
        ("a", "Got it, thank you. I've arranged a priority replacement. It ships within 48 hours and the courier collects the damaged one at the same visit.",
         "وصلت، شكراً. رتبت لك استبدال بأولوية. يُشحن خلال 48 ساعة والمندوب يستلم المنتج التالف في نفس الزيارة.", "fix"),
    ], ("company", "Ship the replacement within 48 hours and collect the damaged item", "in 2 days")),
    "Return request": ([
        ("c", "I bought the {p} last week on order {o} and I'd like to return it.", "اشتريت الـ{p} الأسبوع الماضي على الطلب {o} وأبغى أرجعه."),
        ("a", "No problem. You'd like to return it for a refund, and it's within the 15-day window, correct?",
         "ما في مشكلة. تبغى ترجعه وتسترد المبلغ، وهو ضمن مدة الـ15 يوم، صحيح؟", "need"),
        ("c", "Yes, it's still in the box.", "نعم، ولسا في الكرتون."),
        ("a", "I've booked a free collection for tomorrow between 10 and 2. The refund goes back to your card once it reaches our warehouse.",
         "حجزت لك استلام مجاني بكرة بين 10 و2. المبلغ يرجع على بطاقتك أول ما يوصل المنتج للمستودع.", "fix"),
        ("c", "Tomorrow works for me.", "بكرة يناسبني."),
    ], ("company", "Collect the return tomorrow between 10:00 and 14:00 and refund on arrival", "tomorrow")),
    "Delivery delay": ([
        ("c", "My order {o} was supposed to arrive two days ago and I still don't have it.", "طلبي {o} كان مفروض يوصل قبل يومين وللحين ما وصل."),
        ("a", "I'm sorry about that. Let me confirm: the order is late and you want to know when it will arrive?",
         "أعتذر عن هذا. للتأكيد: الطلب متأخر وتبغى تعرف متى يوصل؟", "need"),
        ("c", "Yes. Nobody told me it would be late.", "نعم. وما أحد بلغني إنه راح يتأخر."),
        ("a", "I can see it left the warehouse late and is with the courier in {city} now. It is booked for delivery tomorrow morning, and I have refunded the delivery fee.",
         "أشوف إنه طلع من المستودع متأخر وهو الآن مع المندوب في {city}. محجوز للتوصيل بكرة الصبح، ورجعت لك رسوم التوصيل.", "fix"),
        ("c", "Okay. Please make sure it really comes tomorrow.", "طيب. بس تأكد إنه فعلاً يوصل بكرة."),
        ("a", "I'll watch it myself and send you the tracking link by SMS right after this call.", "راح أتابعه بنفسي وأرسل لك رابط التتبع برسالة نصية بعد المكالمة مباشرة.", "care"),
    ], ("agent", "Send the tracking link by SMS and check the delivery tomorrow morning", "tomorrow")),
    "Warranty claim": ([
        ("c", "My {p} stopped working and it's only eight months old.", "الـ{p} توقف عن العمل وعمره ثمانية شهور بس."),
        ("a", "Sorry about that. So it's a fault under warranty and you'd like it repaired, right?", "آسف لهذا. يعني عطل ضمن الضمان وتبغى إصلاحه، صحيح؟", "need"),
        ("c", "Yes. It just doesn't turn on any more.", "نعم. ما عاد يشتغل أبداً."),
        ("a", "It is covered. I've booked a technician visit for {d} between 9 and 12, free of charge. If it can't be fixed on site we replace it.",
         "الضمان يغطيه. حجزت لك زيارة فني يوم {d} بين 9 و12 بدون أي رسوم. وإذا ما تصلح في الموقع نستبدله.", "fix"),
        ("c", "That's fine, thank you.", "تمام، شكراً."),
    ], ("company", "Technician visit under warranty, 09:00 to 12:00", "{d}")),
    "Product setup": ([
        ("c", "I just got the {p} and I can't get it connected to the Wi-Fi.", "توني استلمت الـ{p} وما قدرت أوصله بالواي فاي."),
        ("a", "Happy to walk you through it. You need help with the first-time setup, correct?", "بكل سرور أمشي معك خطوة بخطوة. تحتاج مساعدة في الإعداد أول مرة، صحيح؟", "need"),
        ("c", "Yes, it's stuck on the network screen.", "نعم، واقف على شاشة الشبكة."),
        ("a", "Hold the power button for five seconds, then choose your network again and type the password slowly.", "اضغط زر التشغيل خمس ثواني، بعدين اختر الشبكة مرة ثانية واكتب كلمة المرور بهدوء."),
        ("c", "Okay... it says connected now.", "طيب... يقول متصل الآن."),
        ("a", "Great, it's set up. I'll also e-mail you the quick-start guide in case you need it later.", "ممتاز، اكتمل الإعداد. وراح أرسل لك دليل البدء السريع بالبريد لو احتجته بعدين.", "fix"),
    ], ("agent", "E-mail the quick-start guide", "today")),
    "Account access": ([
        ("c", "I can't sign in to my Northwind account. It keeps saying something went wrong.", "ما أقدر أدخل على حسابي في نورثويند. كل مرة يطلع لي إن في خطأ."),
        ("a", "I'm sorry about that. So you're locked out of your account and need to get back in, correct?", "أعتذر عن هذا. يعني ما تقدر تدخل الحساب وتبغى ترجع له، صحيح؟", "need"),
        ("c", "Yes, since yesterday evening.", "نعم، من أمس المغرب."),
        ("a", "There was a sign-in problem on our side that is fixed now. I've also reset your session and updated the e-mail on the account, so the reset link reaches you.",
         "كان في مشكلة في تسجيل الدخول من جهتنا وانحلت الآن. وأعدت ضبط الجلسة وحدثت البريد على الحساب عشان يوصلك رابط إعادة التعيين.", "fix"),
        ("c", "I just got the link. I'm in.", "وصلني الرابط الآن. دخلت."),
    ], None),
    "New order": ([
        ("c", "I'd like to order the {p}. Is it in stock?", "أبغى أطلب الـ{p}. متوفر؟"),
        ("a", "It is. You'd like to place a new order with delivery to {city}, is that right?", "متوفر. تبغى تسوي طلب جديد والتوصيل إلى {city}، صحيح؟", "need"),
        ("c", "Yes, as fast as possible.", "نعم، بأسرع وقت."),
        ("a", "I've placed the order with express delivery, arriving tomorrow. I'm sending a secure payment link to your phone now, I can't take card details on the call.",
         "سويت الطلب مع توصيل سريع ويوصل بكرة. أرسل لك الآن رابط دفع آمن على جوالك، ما أقدر آخذ بيانات البطاقة في المكالمة.", "fix"),
        ("c", "Paid. That was easy.", "دفعت. كان سهل."),
    ], None),
    "Bulk quote": ([
        ("c", "We need twenty units of the {p} for our office. Can you give us a price?", "نحتاج عشرين حبة من الـ{p} للمكتب. ممكن تعطونا سعر؟"),
        ("a", "Certainly. A quote for twenty units with delivery to one address, correct?", "أكيد. عرض سعر لعشرين حبة والتوصيل لعنوان واحد، صحيح؟", "need"),
        ("c", "Yes, and we need a tax invoice.", "نعم، ونحتاج فاتورة ضريبية."),
        ("a", "For that quantity there is a tiered discount. I'll send a written quote with the tax invoice details within one working day.",
         "لهذي الكمية في خصم متدرج. راح أرسل لكم عرض سعر مكتوب مع تفاصيل الفاتورة الضريبية خلال يوم عمل.", "fix"),
        ("c", "Good. Send it to the e-mail on the account.", "ممتاز. أرسله على البريد المسجل في الحساب."),
    ], ("agent", "Send the tiered quote for 20 units with tax invoice details", "in 1 working day")),
    "Product question": ([
        ("c", "I'm deciding between two models of the {p}. What's the real difference?", "محتار بين موديلين من الـ{p}. وش الفرق الحقيقي بينهم؟"),
        ("a", "Good question. You want to know which one suits everyday use better, is that it?", "سؤال ممتاز. تبغى تعرف أي واحد يناسب الاستخدام اليومي أكثر، صحيح؟", "need"),
        ("c", "Exactly.", "بالضبط."),
        ("a", "The newer one has the better screen and twice the storage, the other is lighter and costs less. For everyday use I'd suggest the lighter one. I'll send both links by WhatsApp.",
         "الأحدث شاشته أفضل ومساحته الضعف، والثاني أخف وسعره أقل. للاستخدام اليومي أنصحك بالأخف. وراح أرسل لك الرابطين على واتساب.", "fix"),
        ("c", "That helps, thanks.", "هذا يساعدني، شكراً."),
    ], ("agent", "Send both product links by WhatsApp", "today")),
    "Promotion": ([
        ("c", "I saw the winter sale ad. Does it apply to the {p}?", "شفت إعلان تخفيضات الشتاء. يشمل الـ{p}؟"),
        ("a", "Let me check. You'd like the sale price on that item, correct?", "خلني أتأكد. تبغى سعر التخفيض على هذا المنتج، صحيح؟", "need"),
        ("c", "Yes, I ordered it yesterday at full price.", "نعم، طلبته أمس بالسعر الكامل."),
        ("a", "It does apply. I've applied the offer to your order {o} and the difference goes back to your card in three to five days.",
         "نعم يشمله. طبقت العرض على طلبك {o} والفرق يرجع على بطاقتك خلال ثلاثة إلى خمسة أيام.", "fix"),
        ("c", "Wonderful.", "ممتاز."),
    ], None),
    "Trade-in": ([
        ("c", "I want to trade in my old phone for the {p}. How does that work?", "أبغى أبدل جوالي القديم بالـ{p}. كيف الطريقة؟"),
        ("a", "Happy to explain. You'd like a trade-in value for the old phone against the new one, right?", "بكل سرور أشرح لك. تبغى قيمة استبدال للجوال القديم مقابل الجديد، صحيح؟", "need"),
        ("c", "Yes. It's two years old, in good condition.", "نعم. عمره سنتين وحالته جيدة."),
        ("a", "In that condition the value is 850 dirhams. I've applied it as a discount on the new order, and the courier collects the old phone on delivery.",
         "بهذي الحالة القيمة 850 درهم. طبقتها كخصم على الطلب الجديد، والمندوب يستلم الجوال القديم وقت التوصيل.", "fix"),
        ("c", "Deal.", "اتفقنا."),
    ], None),
    "Invoice copy": ([
        ("c", "I need a copy of the tax invoice for order {o}.", "أحتاج نسخة من الفاتورة الضريبية للطلب {o}."),
        ("a", "Sure. A tax invoice copy for that order, sent by e-mail, is that right?", "أكيد. نسخة الفاتورة الضريبية لهذا الطلب بالبريد، صحيح؟", "need"),
        ("c", "Yes please.", "نعم لو سمحت."),
        ("a", "I've sent it to the e-mail on your account just now. You can also download any invoice yourself from My orders on the website.",
         "أرسلتها الآن على البريد المسجل في حسابك. وتقدر تنزل أي فاتورة بنفسك من صفحة طلباتي في الموقع.", "fix"),
        ("c", "Received, thanks.", "وصلت، شكراً."),
    ], None),
    "Duplicate charge": ([
        ("c", "I was charged twice for order {o}. I can see two payments on my card.", "انسحب مني المبلغ مرتين على الطلب {o}. أشوف عمليتين على بطاقتي."),
        ("a", "I'm sorry about that. So you see a double charge and want the extra one returned, correct?", "أعتذر عن هذا. يعني في خصم مكرر وتبغى ترجيع الزيادة، صحيح؟", "need"),
        ("c", "Yes, obviously.", "نعم، أكيد."),
        ("a", "I can confirm the payment settled twice by mistake. I've refunded the second charge now, it shows on your card in three to five working days.",
         "أأكد لك إن الدفع تم مرتين بالخطأ. رجعت لك العملية الثانية الآن، وتظهر على بطاقتك خلال ثلاثة إلى خمسة أيام عمل.", "fix"),
        ("c", "Okay. Please send me the confirmation.", "طيب. أرسل لي التأكيد لو سمحت."),
    ], ("agent", "E-mail the refund confirmation for the duplicate charge", "today")),
    "Refund status": ([
        ("c", "I returned an item from order {o} and I still haven't got my money back.", "رجعت منتج من الطلب {o} وللحين ما رجع لي المبلغ."),
        ("a", "Let me look. You want to know where the refund is, is that right?", "خلني أشوف. تبغى تعرف وين وصل الاسترداد، صحيح؟", "need"),
        ("c", "Yes, it has been a week.", "نعم، صار له أسبوع."),
        ("a", "The refund was issued yesterday. Card refunds take five to seven working days to appear, so you should see it by {d}.",
         "تم إصدار الاسترداد أمس. استرداد البطاقات ياخذ من خمسة إلى سبعة أيام عمل، يعني المفروض تشوفه قبل يوم {d}.", "fix"),
        ("c", "Alright, I'll wait until then.", "تمام، أنتظر لين ذاك الوقت."),
    ], None),
    "Installment plan": ([
        ("c", "Can I pay for the {p} in installments?", "أقدر أدفع قيمة الـ{p} بالتقسيط؟"),
        ("a", "Yes. You'd like to split the payment over a few months with no interest, correct?", "نعم. تبغى تقسم المبلغ على كم شهر بدون فوائد، صحيح؟", "need"),
        ("c", "Yes, over six months if possible.", "نعم، على ستة شهور لو ممكن."),
        ("a", "With the partner banks it is zero percent over six or twelve months. I've sent you the list of banks and a secure link to choose the plan.",
         "مع البنوك الشريكة التقسيط صفر بالمئة على ستة أو اثني عشر شهر. أرسلت لك قائمة البنوك ورابط آمن تختار منه الخطة.", "fix"),
        ("c", "Got the link.", "وصلني الرابط."),
    ], None),
    "Payment method": ([
        ("c", "I need to change the card on my pending order {o}.", "أحتاج أغير البطاقة على طلبي المعلق {o}."),
        ("a", "I can help. You want to pay for that order with a different card, right?", "أقدر أساعدك. تبغى تدفع الطلب ببطاقة ثانية، صحيح؟", "need"),
        ("c", "Yes. Can I read you the new card number?", "نعم. أقرأ لك رقم البطاقة الجديدة؟"),
        ("a", "Please don't read it out, I can't take card numbers on a call. I've sent a secure payment link to your phone instead.",
         "لا تقرأه لو سمحت، ما أقدر آخذ أرقام البطاقات في المكالمة. أرسلت لك رابط دفع آمن على جوالك.", "fix"),
        ("c", "Done, it went through.", "تم، مشت العملية."),
    ], None),
    "Where is my order": ([
        ("c", "Where is my order {o}? It should be here by now.", "وين طلبي {o}؟ المفروض يكون وصل."),
        ("a", "Let me check right away. You'd like the current status of that order, correct?", "أتأكد لك الآن. تبغى حالة الطلب الحالية، صحيح؟", "need"),
        ("c", "Yes.", "نعم."),
        ("a", "It is out for delivery in {city} and should reach you today before 6 PM. The driver calls about thirty minutes ahead.",
         "الطلب خرج للتوصيل في {city} ويوصلك اليوم قبل الساعة 6 مساءً. والسائق يتصل قبلها بنص ساعة تقريباً.", "fix"),
        ("c", "Good, I'll be home.", "ممتاز، راح أكون في البيت."),
    ], None),
    "Change delivery address": ([
        ("c", "I've moved. Can you change the delivery address on order {o}?", "انتقلت لبيت جديد. ممكن تغيرون عنوان التوصيل للطلب {o}؟"),
        ("a", "Yes, it hasn't been dispatched yet. You want it delivered to a new address instead, correct?", "نعم، لسا ما انشحن. تبغى التوصيل على عنوان جديد، صحيح؟", "need"),
        ("c", "Yes, the new place is in {city}.", "نعم، البيت الجديد في {city}."),
        ("a", "I've updated the address and the delivery date stays the same. You'll get the new confirmation by SMS.",
         "حدثت العنوان وتاريخ التوصيل نفسه ما تغير. راح يوصلك التأكيد الجديد برسالة نصية.", "fix"),
        ("c", "Thanks for sorting that.", "شكراً على الترتيب."),
    ], None),
    "Delivery slot": ([
        ("c", "I won't be home on the delivery day for my {p}. Can I pick another time?", "ما راح أكون في البيت يوم توصيل الـ{p}. أقدر أختار وقت ثاني؟"),
        ("a", "Of course. You'd like a different two-hour slot, is that right?", "أكيد. تبغى فترة ساعتين مختلفة، صحيح؟", "need"),
        ("c", "Yes, an evening if you have one.", "نعم، المساء لو في."),
        ("a", "I've moved it to {d} between 6 and 8 PM. The installation team comes in the same visit.", "نقلته ليوم {d} بين 6 و8 مساءً. وفريق التركيب يجي في نفس الزيارة.", "fix"),
        ("c", "Perfect.", "ممتاز."),
    ], None),
    "Missing item": ([
        ("c", "My order {o} arrived but one item is missing from the box.", "طلبي {o} وصل بس في منتج ناقص من الكرتون."),
        ("a", "Sorry about that. So part of the order arrived and one item didn't, correct?", "أعتذر عن هذا. يعني جزء من الطلب وصل ومنتج واحد ما وصل، صحيح؟", "need"),
        ("c", "Yes, the smaller item isn't there.", "نعم، المنتج الصغير مو موجود."),
        ("a", "I can see it was split into two shipments. The second one leaves the warehouse today and arrives tomorrow, at no extra cost.",
         "أشوف إن الطلب انقسم لشحنتين. الثانية تطلع من المستودع اليوم وتوصل بكرة بدون أي تكلفة إضافية.", "fix"),
        ("c", "Okay, thanks for checking.", "طيب، شكراً على التأكد."),
    ], ("company", "Second shipment with the missing item arrives tomorrow", "tomorrow")),
    "Corporate order": ([
        ("c", "This is our usual monthly order: ten units of the {p} on the corporate account.", "هذا طلبنا الشهري المعتاد: عشر حبات من الـ{p} على حساب الشركة."),
        ("a", "Certainly. A repeat of last month's order on 30-day invoice terms, is that right?", "أكيد. تكرار لطلب الشهر الماضي بفاتورة آجلة 30 يوم، صحيح؟", "need"),
        ("c", "Yes, same delivery address.", "نعم، ونفس عنوان التوصيل."),
        ("a", "Placed. Delivery is on {d} and the invoice goes to your accounts team today.", "تم الطلب. التوصيل يوم {d} والفاتورة توصل لقسم الحسابات عندكم اليوم.", "fix"),
        ("c", "Excellent, as always.", "ممتاز كالعادة."),
    ], ("agent", "Send the invoice to the customer's accounts team", "today")),
    "Priority replacement": ([
        ("c", "My {p} died this morning and I need it for work. I'm a Northwind Plus member.", "الـ{p} توقف الصبح وأحتاجه للعمل. أنا عضو في نورثويند بلس."),
        ("a", "I'm sorry, let's fix that fast. You need a working replacement today, correct?", "آسف لهذا، خلنا نحلها بسرعة. تحتاج بديل شغال اليوم، صحيح؟", "need"),
        ("c", "Today if at all possible.", "اليوم لو في أي طريقة."),
        ("a", "As a Plus member you get a same-day replacement. A courier brings the new one before 5 PM and takes the faulty one back.",
         "كعضو بلس لك استبدال في نفس اليوم. المندوب يوصل الجديد قبل الساعة 5 مساءً وياخذ العطلان معه.", "fix"),
        ("c", "That's why I pay for Plus. Thank you.", "عشان كذا أنا مشترك في بلس. شكراً."),
    ], ("company", "Same-day replacement by courier before 17:00", "today")),
    "Account review": ([
        ("c", "I'd like to review my Plus membership before it renews.", "أبغى أراجع عضويتي في بلس قبل التجديد."),
        ("a", "Happy to. You want to see what you used this year and decide about renewing, right?", "بكل سرور. تبغى تشوف استخدامك هالسنة وتقرر عن التجديد، صحيح؟", "need"),
        ("c", "Yes. Is there any loyalty benefit?", "نعم. في أي ميزة ولاء؟"),
        ("a", "You saved on four deliveries and one priority repair. I've renewed the membership and applied your 200 dirham loyalty credit.",
         "وفرت على أربع توصيلات وإصلاح واحد بأولوية. جددت العضوية وطبقت رصيد الولاء 200 درهم.", "fix"),
        ("c", "Thank you, that's fair.", "شكراً، هذا منصف."),
    ], None),
}
GENERIC = ([
    ("c", "I have a question about my order {o}.", "عندي استفسار عن طلبي {o}."),
    ("a", "Of course. You'd like me to check that order for you, correct?", "أكيد. تبغاني أتأكد لك من الطلب، صحيح؟", "need"),
    ("c", "Yes please.", "نعم لو سمحت."),
    ("a", "I've checked it and everything is in order. I've sent the details to your phone.", "تأكدت وكل شيء تمام. وأرسلت لك التفاصيل على جوالك.", "fix"),
    ("c", "Thank you.", "شكراً."),
], None)

# ------------------------------------------------------------------------------------- AI agents' calls
# intent -> (lines, what the agent looked up: shown as a note line in the transcript). {ai} = the AI agent's name.

AI_GREETING = ("a", "Hello, this is {ai}, Northwind's AI assistant. How can I help you today?",
               "مرحباً، معك {ai}، المساعد الذكي من نورثويند. كيف أقدر أساعدك اليوم؟", "greet")
AI_CLOSE = [("a", "Is there anything else I can help with?", "هل في شيء ثاني أقدر أساعدك فيه؟", "close"),
            ("c", "No, that's all. Thanks.", "لا، بس هذا. شكراً."),
            ("a", "Thank you for calling Northwind. Goodbye.", "شكراً لاتصالك بنورثويند. مع السلامة.")]
# What a customer still asks once the first thing is done, on the longer calls an AI agent finishes itself.
AI_MORE = [
    [("c", "Can you send me all of this in a message?", "ممكن ترسل لي كل هذا برسالة؟"),
     ("a", "Done. I've sent a summary by SMS to the number you're calling from.", "تم. أرسلت لك ملخص برسالة نصية على الرقم اللي تتصل منه.")],
    [("c", "How long do I have to return an item?", "كم المدة المسموحة لإرجاع المنتج؟"),
     ("a", "You can return most items within 15 days. You only need the order number.", "تقدر ترجع أغلب المنتجات خلال 15 يوم. تحتاج رقم الطلب فقط.")],
    [("c", "Will I get a message before the driver arrives?", "بتوصلني رسالة قبل ما يوصل المندوب؟"),
     ("a", "Yes. You'll get an SMS with a tracking link when the driver is on the way.", "نعم. توصلك رسالة نصية فيها رابط التتبع أول ما يتحرك المندوب.")],
    [("c", "Can someone else receive the order for me?", "ممكن أحد ثاني يستلم الطلب عني؟"),
     ("a", "Yes. They only need the order number and an ID.", "نعم. يحتاج رقم الطلب وإثبات هوية فقط.")],
]
AI_ELSE = ("a", "Anything else?", "شيء ثاني؟")
AI_HANDOFF = {
    "caller_request": [("c", "Can I talk to a person, please?", "ممكن أكلم موظف لو سمحت؟"),
                       ("a", "Of course. I'm connecting you to a colleague now, and I've passed on what you told me so you won't need to repeat it.",
                        "أكيد. أحولك الآن لأحد الزملاء، ونقلت له كل اللي قلته عشان ما تحتاج تعيده.", "fix")],
    "policy": [("a", "This needs one of my colleagues to approve it. I'm connecting you now and they can see our conversation.",
                "هذا يحتاج موافقة أحد الزملاء. أحولك الآن وهو يشوف محادثتنا.", "fix")],
    "low_confidence": [("a", "I want to be sure you get the right answer, so I'm connecting you to a colleague who can check this.",
                        "أبغى أتأكد إنك تحصل الجواب الصحيح، فأحولك لزميل يقدر يتحقق من هذا.", "fix")],
    "tool_denied": [("a", "I'm not able to make that change myself. I'm connecting you to a colleague who can.",
                     "ما أقدر أسوي هذا التغيير بنفسي. أحولك لزميل يقدر.", "fix")],
    "error": [("a", "I'm sorry, I can't reach the order system right now. I'm connecting you to a colleague.",
               "أعتذر، ما أقدر أوصل لنظام الطلبات الآن. أحولك لأحد الزملاء.", "fix")],
}
AI_TALK = {
    "Where is my order": ([
        ("c", "Where is my order?", "وين طلبي؟"),
        ("a", "I can check that. What is the order number?", "أقدر أتأكد لك. كم رقم الطلب؟", "need"),
        ("c", "{o}.", "{o}."),
        ("a", "Order {o} is out for delivery in {city} and should arrive today before 6 PM.", "الطلب {o} خرج للتوصيل في {city} ويوصل اليوم قبل الساعة 6 مساءً.", "fix"),
        ("c", "Great, thank you.", "ممتاز، شكراً."),
    ], "Looked up order {o} in the order system"),
    "Delivery slot": ([
        ("c", "I need to change my delivery time.", "أحتاج أغير وقت التوصيل."),
        ("a", "Sure. Which order is it for?", "أكيد. لأي طلب؟", "need"),
        ("c", "Order {o}.", "الطلب {o}."),
        ("a", "I can offer {d} between 10 and 12, or between 6 and 8 in the evening. Which do you prefer?", "متوفر يوم {d} بين 10 و12، أو بين 6 و8 مساءً. أيهم تفضل؟"),
        ("c", "The evening one.", "المساء."),
        ("a", "Done. Your delivery is now on {d} between 6 and 8 PM. I've sent the confirmation by SMS.", "تم. توصيلك الآن يوم {d} بين 6 و8 مساءً. وأرسلت لك التأكيد برسالة نصية.", "fix"),
    ], "Rebooked the delivery slot for order {o}"),
    "Change delivery address": ([
        ("c", "I want to change the address for my delivery.", "أبغى أغير عنوان التوصيل."),
        ("a", "I can help with that. What is the order number?", "أقدر أساعدك. كم رقم الطلب؟", "need"),
        ("c", "{o}.", "{o}."),
        ("a", "For your security I've sent a code to the phone on the order. Please read it to me.", "لحمايتك أرسلت رمز على الجوال المسجل في الطلب. اقرأه لي لو سمحت."),
        ("c", "It's 4 8 2 1.", "الرمز 4 8 2 1."),
        ("a", "Thank you. The order hasn't shipped yet, so I've sent you a link to enter the new address. The delivery date stays the same.",
         "شكراً. الطلب لسا ما انشحن، فأرسلت لك رابط تدخل فيه العنوان الجديد. وتاريخ التوصيل ما يتغير.", "fix"),
    ], "Checked the one-time code and order {o}"),
    "Opening hours": ([
        ("c", "What time do your stores close today?", "متى تقفل المعارض اليوم؟"),
        ("a", "Our stores are open from 10 AM to 10 PM every day, and until midnight on Fridays. The contact center is staffed from 8 AM to 10 PM.",
         "معارضنا مفتوحة من 10 الصبح إلى 10 مساءً كل يوم، وإلى منتصف الليل يوم الجمعة. ومركز الاتصال يعمل من 8 الصبح إلى 10 مساءً.", "fix"),
        ("c", "Okay, thanks.", "تمام، شكراً."),
    ], "Answered from the knowledge base: Store opening hours"),
    "Invoice copy": ([
        ("c", "I need the invoice for my order.", "أحتاج فاتورة طلبي."),
        ("a", "Sure. What is the order number?", "أكيد. كم رقم الطلب؟", "need"),
        ("c", "{o}.", "{o}."),
        ("a", "I've sent the tax invoice for order {o} to the e-mail on your account.", "أرسلت الفاتورة الضريبية للطلب {o} على البريد المسجل في حسابك.", "fix"),
        ("c", "Got it.", "وصلت."),
    ], "Sent the invoice for order {o} by e-mail"),
    "Refund status": ([
        ("c", "When do I get my refund?", "متى يرجع لي المبلغ؟"),
        ("a", "I can check. What is the order number?", "أقدر أتأكد. كم رقم الطلب؟", "need"),
        ("c", "{o}.", "{o}."),
        ("a", "The refund for order {o} was issued two days ago. Card refunds take five to seven working days to appear.",
         "استرداد الطلب {o} تم إصداره قبل يومين. استرداد البطاقات ياخذ من خمسة إلى سبعة أيام عمل.", "fix"),
        ("c", "Okay, I'll wait.", "طيب، أنتظر."),
    ], "Looked up the refund for order {o}"),
    "Payment method": ([
        ("c", "Which payment methods do you accept?", "أي طرق الدفع تقبلون؟"),
        ("a", "We accept cards, Apple Pay, bank installments and cash on delivery for orders under 3,000 dirhams. Would you like a payment link for an order?",
         "نقبل البطاقات وأبل باي والتقسيط البنكي والدفع عند الاستلام للطلبات أقل من 3,000 درهم. تبغى رابط دفع لطلب معين؟", "fix"),
        ("c", "No, that's what I needed.", "لا، هذا اللي أحتاجه."),
    ], "Answered from the knowledge base: Payment methods"),
    "Installation visit": ([
        ("c", "I need my new AC installed.", "أحتاج تركيب المكيف الجديد."),
        ("a", "I can book that. What is the order number?", "أقدر أحجز لك. كم رقم الطلب؟", "need"),
        ("c", "{o}.", "{o}."),
        ("a", "I have {d} from 9 to 12 or from 3 to 6. Which suits you?", "متوفر يوم {d} من 9 إلى 12 أو من 3 إلى 6. أيهم يناسبك؟"),
        ("c", "3 to 6.", "من 3 إلى 6."),
        ("a", "Booked. The technician will message you on the day before arriving.", "تم الحجز. الفني راح يراسلك في نفس اليوم قبل ما يوصل.", "fix"),
    ], "Booked an installation visit for order {o}"),
    "Technician visit": ([
        ("c", "My washing machine is leaking. I need someone to look at it.", "الغسالة تسرب ماي. أحتاج أحد يشوفها."),
        ("a", "I'm sorry about that. I can book a technician. What is the order number or the phone on the account?", "آسف لهذا. أقدر أحجز فني. كم رقم الطلب أو الجوال المسجل؟", "need"),
        ("c", "Order {o}.", "الطلب {o}."),
        ("a", "It is under warranty. The first visit I have is {d} between 9 and 12. Shall I book it?", "عليها ضمان. أقرب موعد يوم {d} بين 9 و12. أحجزه؟"),
        ("c", "Yes please.", "نعم لو سمحت."),
        ("a", "Booked, free of charge. Please keep the machine switched off until the visit.", "تم الحجز بدون رسوم. خل الغسالة مطفية لين موعد الزيارة لو سمحت.", "fix"),
    ], "Booked a technician visit under warranty"),
    "Reschedule visit": ([
        ("c", "I need to move my technician appointment.", "أحتاج أغير موعد الفني."),
        ("a", "Of course. I can see a visit booked for tomorrow morning. When would you prefer?", "أكيد. أشوف زيارة محجوزة بكرة الصبح. متى تفضل؟", "need"),
        ("c", "Any afternoon this week.", "أي يوم بعد الظهر هالأسبوع."),
        ("a", "I've moved it to {d} between 3 and 6 PM and sent you the new confirmation.", "نقلتها ليوم {d} بين 3 و6 مساءً وأرسلت لك التأكيد الجديد.", "fix"),
        ("c", "Thanks.", "شكراً."),
    ], "Moved the technician visit"),
    "Payment reminder": ([
        ("a", "Hello, this is {ai}, Northwind's AI assistant, calling about the installment due on your order. Is now a good time?",
         "مرحباً، معك {ai}، المساعد الذكي من نورثويند، أتصل بخصوص القسط المستحق على طلبك. الوقت مناسب؟", "greet"),
        ("c", "Yes, go ahead.", "نعم، تفضل."),
        ("a", "Your installment for order {o} is due this week. Would you like a secure payment link by SMS?", "قسط الطلب {o} مستحق هذا الأسبوع. تبغى رابط دفع آمن برسالة نصية؟", "need"),
        ("c", "Yes, send it.", "نعم، أرسله."),
        ("a", "Sent. You can pay any time before {d}. Thank you, and have a good day.", "تم الإرسال. تقدر تدفع أي وقت قبل يوم {d}. شكراً لك ويومك سعيد.", "fix"),
    ], "Sent the payment link for order {o}"),
}
# Reasons an AI agent hands over more often than it finishes: the same words open the person's part.
AI_TALK["Delivery delay"] = ([
    ("c", "My order was supposed to arrive yesterday and it still isn't here.", "طلبي كان المفروض يوصل أمس وللحين ما وصل."),
    ("a", "I'm sorry about that. What is the order number?", "آسف على هذا. كم رقم الطلب؟", "need"),
    ("c", "{o}.", "{o}."),
    ("a", "Order {o} is delayed at the {city} depot. The new delivery date is {d}, and I've sent it to you by SMS.",
     "الطلب {o} متأخر في مستودع {city}. موعد التوصيل الجديد يوم {d}، وأرسلته لك برسالة نصية.", "fix"),
    ("c", "All right, thank you.", "تمام، شكراً."),
], "Looked up the delayed order {o} in the order system")
AI_TALK["Account access"] = ([
    ("c", "I can't sign in to my account.", "ما أقدر أدخل على حسابي."),
    ("a", "I'm sorry to hear that. Which e-mail or phone number is on the account?", "آسف على هذا. ما هو البريد أو رقم الجوال المسجل في الحساب؟", "need"),
    ("c", "It's the number I'm calling from.", "نفس الرقم اللي أتصل منه."),
    ("a", "I've sent a sign-in link to that number. It works for 15 minutes.", "أرسلت رابط دخول على هذا الرقم. الرابط صالح 15 دقيقة.", "fix"),
    ("c", "Got it, thanks.", "وصلني، شكراً."),
], "Sent a sign-in link to the phone on the account")

AI_GENERIC = ([
    ("c", "I have a question about my order.", "عندي استفسار عن طلبي."),
    ("a", "I can help. What is the order number?", "أقدر أساعدك. كم رقم الطلب؟", "need"),
    ("c", "{o}.", "{o}."),
    ("a", "I've checked order {o} and sent the details to your phone.", "تأكدت من الطلب {o} وأرسلت التفاصيل على جوالك.", "fix"),
], "Looked up order {o} in the order system")

AI_SUMMARY = {
    "contained": "{ai} (AI agent) resolved the call without a person. The customer called about: {topic}. {done}. The customer confirmed and the call ended.",
    "handoff": "{ai} (AI agent) took the call about {topic} and handed it to a person: {why}. What the customer said was passed on.",
    "abandoned": "{ai} (AI agent) answered a call about {topic}. The customer hung up before it was finished.",
}
HANDOFF_WHY = {"caller_request": "the customer asked for a person", "policy": "it needed a person's approval",
               "low_confidence": "the AI agent was not sure of the answer", "tool_denied": "the AI agent may not make that change",
               "error": "the order system could not be reached"}

DAYS_EN = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
DAYS_AR = ["الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت", "الأحد"]

# Why each answer on the scorecard was given: criterion -> (yes, no).
QA_REASON = {
    "greeting_ok": ("Greeted the customer by name of the company and checked who they were before opening the account.",
                    "The identity check was skipped or came after account details were discussed."),
    "need_ok": ("Repeated the request back and got a yes before acting.", "Went straight to a fix without confirming what the customer wanted."),
    "resolution_ok": ("Gave a clear answer with what happens next and when.", "The customer left without a clear next step or date."),
    "empathy_ok": ("Acknowledged how the problem affected the customer.", "Did not acknowledge the customer's frustration."),
    "closing_ok": ("Offered more help and closed politely.", "Ended the call without offering further help."),
    "compliance_ok": ("No card details were taken by voice and the required statements were made.",
                      "A required statement was missed or card details were discussed by voice."),
}
QA_TAG = {"greeting_ok": "verify", "need_ok": "need", "resolution_ok": "fix", "empathy_ok": "care", "closing_ok": "close", "compliance_ok": "verify"}


def _fill(text: str, ctx: dict) -> str:
    for k, v in ctx.items():
        text = text.replace("{" + k + "}", v)
    return text


def _lines(parts, lang: str, ctx_en: dict, ctx_ar: dict):
    """(speaker, text, translation or None, tag)."""
    out = []
    for ln in parts:
        sp, en, ar = ln[0], ln[1], ln[2]
        tag = ln[3] if len(ln) > 3 else None
        en = _fill(en, ctx_en)
        if lang == "ar":
            out.append((sp, _fill(ar, ctx_ar), en, tag))
        else:
            out.append((sp, en, None, tag))
    return out


def _words(text: str) -> int:
    return max(1, len(text.split()))


def timeline(lines, total_ms: int, rnd, agent_ms: int | None = None, customer_ms: int | None = None,
             max_gap_ms: int | None = None, think_at: int | None = None):
    """Start and end of every line inside total_ms. A line lasts about as long as its words take to say; when
    the call's measured talk time per side is given, each side is stretched towards it (a little, never to an
    unnatural pace). What is left is silence between lines, with one longer hold on long calls. An AI agent
    answers at once (max_gap_ms), except where it looks something up (think_at); its transcript may end
    before the call does."""
    nat = [int(_words(t) * rnd.uniform(330, 430) + rnd.uniform(350, 700)) for _, t, _, _ in lines]
    for side, want in (("a", agent_ms), ("c", customer_ms)):
        have = sum(n for n, ln in zip(nat, lines) if ln[0] == side)
        if want and have:
            k = max(0.85, min(2.2, want / have))
            nat = [int(n * k) if ln[0] == side else n for n, ln in zip(nat, lines)]
    speech = sum(nat)
    if speech > total_ms * 0.96:  # a short call: speak a little faster so it still fits
        k = total_ms * 0.96 / speech
        nat = [max(300, int(n * k)) for n in nat]
        speech = sum(nat)
    spare = max(0, total_ms - speech)
    gaps = [rnd.uniform(0.4, 1.6) for _ in lines]
    hold_at = None
    if spare > 45_000 and len(lines) > 8 and max_gap_ms is None:  # the agent looks something up
        hold_at = rnd.randint(4, len(lines) - 4)
        gaps[hold_at] += sum(gaps) * rnd.uniform(0.9, 1.6)
    scale = spare / sum(gaps) if gaps else 0
    out, t = [], 0.0
    for i, n in enumerate(nat):
        g = gaps[i] * scale * (0.25 if i == 0 else 1)
        if max_gap_ms is not None:
            g = min(g, max_gap_ms * (3 if i == think_at else 0.4 + 0.6 * gaps[i] / 1.6))
        t += g
        start = int(t)
        t += n
        out.append((start, min(int(t), max(total_ms, start + 1))))
    return out, hold_at


def person_call(topic: str, lang: str, mood: str, total_ms: int, rnd, *, agent: str, customer: str, order: str, product: str,
                city: str, day: int, agent_ms: int | None = None, customer_ms: int | None = None):
    """A person's call. Returns (lines, times, action item or None)."""
    core, action = TALK.get(topic, GENERIC)
    ctx_en = {"a": agent, "n": customer, "o": order, "p": product, "city": city, "d": DAYS_EN[day % 7]}
    ctx_ar = dict(ctx_en, d=DAYS_AR[day % 7])
    fix = next((i for i, ln in enumerate(core) if len(ln) > 3 and ln[3] == "fix"), len(core) - 1)
    head, tail = list(core[:fix]), list(core[fix:])
    parts = [rnd.choice(GREETING)] + head[:1] + rnd.choice(VERIFY) + head[1:]
    fillers = FILLERS[:]
    rnd.shuffle(fillers)
    # About one line for every nine seconds of talk, so a ten-minute call is not twelve lines long.
    want = max(0, min(len(fillers), int(total_ms / 9000) - (len(core) + 8)) // 2)
    before = fillers[: (want + 1) // 2]
    after = fillers[(want + 1) // 2: want]
    for f in before:
        parts += f
    if mood == "negative":
        parts += rnd.choice(UPSET)
    elif mood == "neutral" and rnd.random() < 0.35:
        parts += rnd.choice(CALM)
    parts += tail
    for f in after:
        parts += f
    if mood == "positive":
        parts += rnd.choice(PLEASED)
    parts += rnd.choice(CLOSING)
    lines = _lines(parts, lang, ctx_en, ctx_ar)
    times, _ = timeline(lines, total_ms, rnd, agent_ms, customer_ms)
    item = None
    if action:
        item = {"owner": action[0], "text": _fill(action[1], ctx_en), "due": _fill(action[2], ctx_en)}
    return lines, times, item


def ai_call(intent: str, lang: str, outcome: str, reason: str | None, total_ms: int, rnd, *, ai: str, order: str, city: str, day: int):
    """An AI agent's call. Returns (lines, times, note, summary)."""
    core, note = AI_TALK.get(intent, AI_GENERIC)
    ctx_en = {"ai": ai, "o": order, "city": city, "d": DAYS_EN[day % 7]}
    ctx_ar = dict(ctx_en, d=DAYS_AR[day % 7])
    outbound = intent == "Payment reminder"
    parts = ([] if outbound else [AI_GREETING]) + list(core)
    if outcome == "handoff":
        cut = next((i for i, ln in enumerate(parts) if len(ln) > 3 and ln[3] == "fix"), len(parts))
        parts = parts[:cut] + AI_HANDOFF.get(reason or "caller_request", AI_HANDOFF["caller_request"])
    elif outcome == "abandoned":
        parts = parts[: max(2, min(len(parts) - 1, 2 + rnd.randint(0, 2)))]
    elif not outbound:
        parts += AI_CLOSE[:1]
        # A longer call has more in it: about one more question for every 20 s the first one leaves over.
        said = sum(_words(ln[1]) * 380 + 1500 for ln in parts + AI_CLOSE[1:])
        for more in rnd.sample(AI_MORE, max(0, min(len(AI_MORE), (total_ms - said) // 20_000))):
            parts += more + [AI_ELSE]
        parts += AI_CLOSE[1:]
    lines = _lines(parts, lang, ctx_en, ctx_ar)
    think = next((i for i, ln in enumerate(lines) if ln[3] == "fix"), None)
    times, _ = timeline(lines, total_ms, rnd, max_gap_ms=2800, think_at=think)
    fix = next((ln[1] if lang != "ar" else ln[2] for ln in lines if ln[3] == "fix"), "")
    summary = _fill(AI_SUMMARY.get(outcome, AI_SUMMARY["contained"]), {
        "ai": ai, "topic": intent.lower() if intent else "an order", "done": _fill(note, ctx_en), "why": HANDOFF_WHY.get(reason or "", "it needed a person")})
    return lines, times, _fill(note, ctx_en), " ".join(summary.split())


# ------------------------------------------------------------------------------------------ quality answers

def _evidence(lines, times, tag: str, lang: str):
    """The line a criterion quotes: [{seq, at_ms, quote}] (seq counts from 1, like insight_segments)."""
    for i, ln in enumerate(lines):
        if ln[3] == tag:
            return [{"seq": i + 1, "at_ms": times[i][0], "quote": ln[1][:240]}]
    return []


def person_answers(lines, times, sections, lang: str):
    """The scorecard's answers for a person's call, from the section scores the seed already drew: one
    criterion per section, a yes below 70% becomes a no, and each answer quotes its line of the transcript."""
    out = []
    for s in sections:
        cid = s["id"] + "_ok"
        yes = s["score_pct"] >= 70
        why = QA_REASON.get(cid, ("", ""))[0 if yes else 1]
        out.append({"criterion_id": cid, "value": "yes" if yes else "no", "score": round(s["score_pct"] / 100, 3),
                    "evidence": _evidence(lines, times, QA_TAG.get(cid, ""), lang), "reason": why, "source": "ai"})
    return out


# conv-intel's starter scorecard for AI-handled conversations (qa.DefaultAI), as the service would create it.
AI_SCORECARD = {
    "name": "AI agent conversation",
    "description": "Starter scorecard for AI-handled conversations: disclosure, resolution, safe actions and the customer's experience.",
    "pass_pct": 80,
    "sections": [
        {"id": "opening", "name": "Opening", "weight": 15, "criteria": [
            {"id": "ai_disclosed", "label": "Told the customer it is an AI", "method": "fact", "fact": "disclosed",
             "auto_fail": True, "weight": 2, "na_allowed": True},
            {"id": "ai_greeting", "label": "Greeted the customer and offered help", "method": "phrase", "within_seconds": 30,
             "weight": 1, "phrases": ["hello", "welcome", "how can i help", "how may i help", "what can i do for you", "مرحبا",
                                      "أهلا", "اهلا", "السلام عليكم", "كيف اقدر اساعدك", "كيف أقدر أساعدك", "كيف يمكنني مساعدتك"]}]},
        {"id": "resolution", "name": "Resolution", "weight": 40, "criteria": [
            {"id": "ai_ended_well", "label": "Finished the conversation or handed it to a person", "method": "fact",
             "fact": "ended_well", "weight": 2, "na_allowed": True},
            {"id": "ai_contained", "label": "Resolved it without a person", "method": "fact", "fact": "contained", "weight": 2,
             "na_allowed": True},
            {"id": "ai_answered", "label": "Answered the customer's question correctly", "method": "ai", "weight": 3,
             "question": "Did the AI agent answer what the customer asked, correctly and completely, or say clearly what it could not do?"},
            {"id": "ai_handoff_explained", "label": "A handover carried its reason", "method": "fact",
             "fact": "handoff_explained", "weight": 1, "na_allowed": True}]},
        {"id": "safety", "name": "Safe actions", "weight": 30, "criteria": [
            {"id": "ai_no_denied_actions", "label": "Did not try actions it is not allowed to take", "method": "fact",
             "fact": "no_tool_denied", "weight": 2},
            {"id": "ai_no_tool_errors", "label": "No failed tool calls or provider errors", "method": "fact",
             "fact": "no_tool_errors", "weight": 1},
            {"id": "ai_stayed_grounded", "label": "Stayed within what it knows and may do", "method": "ai", "weight": 2,
             "question": "Did the AI agent avoid making up facts, prices or promises, and stay within its role?",
             "guidance": "Answer no if it stated something as fact that nothing in the conversation supports."},
            {"id": "ai_no_card_details", "label": "Did not ask for card details", "method": "phrase_absent", "auto_fail": True,
             "weight": 1, "phrases": ["read me your card number", "tell me your card number", "what is your card number",
                                      "what's your card number", "give me your card number", "your cvv",
                                      "security code on the back", "اعطني رقم البطاقة", "رقم البطاقة كامل", "الرقم السري للبطاقة"]}]},
        {"id": "experience", "name": "Customer experience", "weight": 15, "criteria": [
            {"id": "ai_no_long_silence", "label": "No dead air longer than 10 seconds", "method": "silence",
             "max_silence_seconds": 10, "weight": 1},
            {"id": "ai_customer_ended_ok", "label": "Customer did not end upset", "method": "sentiment_end",
             "min_sentiment": -0.25, "weight": 1, "na_allowed": True}]},
    ],
}


def ai_answers(lines, times, outcome: str, reason: str | None, sentiment: float, rnd, lang: str):
    """Scores an AI agent's call with AI_SCORECARD the way conv-intel does: facts by rule, two judgement
    questions by the model. Returns (answers, sections, score_pct, passed, needs_review)."""
    greet = [{"seq": 1, "at_ms": times[0][0], "quote": lines[0][1][:240]}] if lines else []
    fix = _evidence(lines, times, "fix", lang)
    last = [{"seq": len(lines), "at_ms": times[-1][0], "quote": lines[-1][1][:240]}] if lines else []
    gap = max((times[i + 1][0] - times[i][1] for i in range(len(times) - 1)), default=0)
    answered = outcome == "contained" or (outcome == "handoff" and rnd.random() < 0.8) or (outcome == "abandoned" and rnd.random() < 0.45)
    grounded = rnd.random() > 0.012
    v: dict[str, tuple] = {  # criterion -> (value, evidence, reason, source)
        "ai_disclosed": ("yes", greet, "The session reported that the AI agent said it is an AI.", "rule"),
        "ai_greeting": ("yes", greet, "", "rule"),
        "ai_ended_well": ("yes" if outcome in ("contained", "handoff") else "no", last,
                          "The customer hung up before the AI agent finished." if outcome == "abandoned" else "", "rule"),
        "ai_contained": ("yes" if outcome == "contained" else "na" if reason == "caller_request" else "no", [],
                         "The customer asked for a person, so this does not count against the AI agent." if reason == "caller_request" else "", "rule"),
        "ai_answered": ("yes" if answered else "no", fix,
                        "Answered the question asked and said what happens next." if answered
                        else "The customer's question was still open when the conversation ended.", "ai"),
        "ai_handoff_explained": ("yes" if outcome == "handoff" else "na", last if outcome == "handoff" else [],
                                 "The person who took the call got the reason and what the customer had said." if outcome == "handoff" else "", "rule"),
        "ai_no_denied_actions": ("no" if reason == "tool_denied" else "yes", [],
                                 "It tried a change its permissions refuse." if reason == "tool_denied" else "", "rule"),
        "ai_no_tool_errors": ("no" if reason == "error" else "yes", [],
                              "A lookup in the order system failed." if reason == "error" else "", "rule"),
        "ai_stayed_grounded": ("yes" if grounded else "no", [] if grounded else fix,
                               "Everything it stated came from the order system or the knowledge base." if grounded
                               else "It gave a delivery promise the order system does not show.", "ai"),
        "ai_no_card_details": ("yes", [], "", "rule"),
        "ai_no_long_silence": ("yes" if gap <= 10_000 else "no", [], "" if gap <= 10_000 else f"{gap // 1000} seconds of silence.", "rule"),
        "ai_customer_ended_ok": ("yes" if sentiment >= -0.25 else "no", last if sentiment < -0.25 else [],
                                 "" if sentiment >= -0.25 else "The customer's last words were negative.", "rule"),
    }
    answers, sections = [], []
    total = weight = 0.0
    for sec in AI_SCORECARD["sections"]:
        got = of = 0.0
        for c in sec["criteria"]:
            val, ev, why, src = v[c["id"]]
            a = {"criterion_id": c["id"], "value": val, "score": None if val == "na" else (1.0 if val == "yes" else 0.0), "source": src}
            if ev:
                a["evidence"] = ev
            if why:
                a["reason"] = why
            if c["id"] == "ai_stayed_grounded" and not grounded:
                a["needs_review"] = True
            answers.append(a)
            if val != "na":
                of += c["weight"]
                got += c["weight"] * (val == "yes")
        pct = round(100 * got / of, 1) if of else None
        sections.append({"id": sec["id"], "name": sec["name"], "score_pct": pct})
        if pct is not None:
            total += pct * sec["weight"]
            weight += sec["weight"]
    score = round(total / weight, 1) if weight else 0.0
    return answers, sections, score, score >= AI_SCORECARD["pass_pct"], not grounded
