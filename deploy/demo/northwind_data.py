"""Static content of the Northwind Demo company (build plan P0-04).

Everything here is made up: people, customers, products, numbers and articles. Northwind is a
fictional electronics and home appliance retailer in the UAE with a contact center in Dubai. Names
and queues match the sales deck's mock screens (deploy/demo/README.md).
"""

TENANT_ID = "4e4f5254-4857-4e44-8000-000000000001"  # fixed so voice-agent config can name it
SLUG = "northwind"
NAME = "Northwind Demo"
SIP_DOMAIN = "northwind.demo"
MAIL_DOMAIN = "northwind.demo"
TIME_ZONE = "Asia/Dubai"
UTC_OFFSET_H = 4
CURRENCY = "AED"
MAIN_NUMBER = "+97145550100"

# Office hours: the staffed hours of the three shifts (08:00-22:00 every day), shorter on National Day.
# Reports use it for "answered outside office hours" (migration 110); the IVR can share it.
BUSINESS_HOURS_ID = "4e4f5254-4857-4e44-8000-0000000000b1"  # fixed, so the seed's random draws do not move
BUSINESS_HOURS = {
    "name": "Business hours",
    "weekly": [{"days": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], "open": "08:00", "close": "22:00"}],
    "holidays": [{"name": "UAE National Day", "date": "2025-12-02", "end_date": "2025-12-03", "recurring": "yearly",
                  "hours": [{"open": "10:00", "close": "18:00"}]}],
}

# name, languages, shift ("am" 08:00, "mid" 09:00, "pm" 13:30; 8.5 hours each), queues (by key)
AGENTS = [
    ("Aisha Rahman", ["en", "ar"], "am", ["support", "arabic", "vip", "orders"]),
    ("Omar Khalid", ["en", "ar"], "am", ["sales", "arabic", "vip"]),
    ("Priya Menon", ["en"], "mid", ["support", "orders"]),
    ("Fatima Nasser", ["en", "ar"], "am", ["billing", "arabic"]),
    ("Daniel Reyes", ["en"], "mid", ["sales", "support", "vip"]),
    ("Youssef Amin", ["en", "ar"], "pm", ["support", "arabic", "orders", "sales"]),
    ("Sara Al Mansoori", ["en", "ar"], "am", ["vip", "arabic", "billing"]),
    ("Joanna Cruz", ["en"], "pm", ["support", "orders"]),
    ("Layla Haddad", ["en", "ar"], "mid", ["sales", "arabic"]),
    ("Mohammed Kareem", ["en", "ar"], "am", ["support", "arabic", "orders"]),
    ("Rahul Sharma", ["en"], "mid", ["billing", "support"]),
    ("Tariq Bakr", ["en", "ar"], "pm", ["orders", "arabic"]),
    ("Hessa Nabil", ["en", "ar"], "am", ["arabic", "support", "vip"]),
    ("Zainab Ali", ["en", "ar"], "pm", ["billing", "arabic"]),
    ("Kevin Mathew", ["en"], "mid", ["sales", "support", "vip"]),
    ("Nadia Saleh", ["en", "ar"], "am", ["support", "arabic", "vip", "orders"]),
    ("Elena Fernandes", ["en"], "mid", ["support", "orders", "sales"]),
    ("Waleed Darwish", ["en", "ar"], "pm", ["support", "arabic", "sales"]),
    ("Bilal Ahmed", ["en"], "mid", ["billing", "sales"]),
    ("Grace Tan", ["en"], "am", ["sales", "vip"]),
    ("Ibrahim Mostafa", ["en", "ar"], "mid", ["arabic", "orders"]),
    ("Carlos Lopez", ["en"], "pm", ["support", "sales", "billing"]),
    ("Pooja Verma", ["en"], "mid", ["billing", "orders"]),
    ("Usman Dar", ["en"], "pm", ["support", "orders", "billing"]),
    ("Amal Jaber", ["en", "ar"], "pm", ["arabic", "billing"]),
    ("Qasim Saeed", ["en", "ar"], "pm", ["sales", "arabic"]),
    ("Vikram Rao", ["en"], "mid", ["support", "billing", "orders"]),
    ("Xavier Ortiz", ["en"], "pm", ["support", "sales"]),
    ("Maryam Mubarak", ["en", "ar"], "am", ["vip", "arabic"]),
    ("Dina Shams", ["en", "ar"], "pm", ["support", "arabic", "orders"]),
    ("Faisal Al Hashimi", ["en", "ar"], "mid", ["sales", "vip", "arabic"]),
    ("Hana Khoury", ["en", "ar"], "pm", ["billing", "arabic"]),
    ("Jasmine Lim", ["en"], "am", ["support", "orders", "sales"]),
    ("Rania Nouri", ["en", "ar"], "pm", ["support", "arabic", "vip"]),
    ("Samir Tawfik", ["en", "ar"], "mid", ["orders", "arabic"]),
    ("Tom Walsh", ["en"], "pm", ["sales", "billing"]),
    ("Yasmin Barakat", ["en", "ar"], "pm", ["vip", "arabic", "support"]),
    ("Ziad Kanaan", ["en", "ar"], "pm", ["support", "arabic", "billing", "orders"]),
]
assert len(AGENTS) == 38

SUPERVISORS = [("Reem Al Suwaidi", ["en", "ar"]), ("James Carter", ["en"]), ("Mona Fathy", ["en", "ar"])]
ADMIN = ("Northwind admin", "admin")

# key, name, display, number, skills, sla, share of human calls, mean talk s, patience s, ai agent
QUEUES = [
    ("support", "customer_support", "Customer support", "8001", ["english"], 30, 0.34, 330, 110, None),
    ("sales", "sales", "Sales", "8002", ["english", "sales"], 20, 0.17, 400, 80, None),
    ("billing", "billing", "Billing", "8003", ["english", "billing"], 30, 0.16, 260, 100, "sami"),
    ("arabic", "arabic_priority", "Arabic priority line", "8004", ["arabic"], 20, 0.16, 300, 120, None),
    ("orders", "order_tracking", "Order tracking", "8005", ["english"], 30, 0.12, 190, 90, "noor"),
    ("vip", "vip_desk", "VIP desk", "8006", ["english", "vip"], 15, 0.05, 420, 150, None),
]
# Queue targets (P1-10, migration 073): service level goal % and abandon limit %. Some are set
# tight on purpose so the wallboard and Analytics show a queue below target on a busy demo day.
TARGETS = {"support": (80, 8), "sales": (85, 5), "billing": (80, 6), "arabic": (90, 5), "orders": (80, 8), "vip": (95, 3)}
SKILLS = {
    "english": "Speaks English with customers",
    "arabic": "Speaks Arabic with customers",
    "sales": "Quotes, orders and upgrades",
    "billing": "Invoices, refunds and installments",
    "vip": "Northwind Plus members and corporate accounts",
}

# Topics (intents) per queue: (english label, arabic customer phrase)
TOPICS = {
    "support": ["Damaged item", "Return request", "Delivery delay", "Warranty claim", "Product setup", "Account access"],
    "sales": ["New order", "Bulk quote", "Product question", "Promotion", "Trade-in"],
    "billing": ["Invoice copy", "Duplicate charge", "Refund status", "Installment plan", "Payment method"],
    "arabic": ["Delivery delay", "Refund status", "Warranty claim", "Return request", "Installment plan"],
    "orders": ["Where is my order", "Change delivery address", "Delivery slot", "Missing item"],
    "vip": ["Corporate order", "Priority replacement", "Account review"],
}

# AI agents (the deck's names). channel shares are of each agent's sessions.
AI_AGENTS = [
    {"id": "noor", "name": "Noor", "role": "Reception and order tracking", "queue": "orders",
     "contain_start": 0.58, "contain_end": 0.74, "topics": ["Where is my order", "Delivery slot", "Change delivery address", "Opening hours"]},
    {"id": "sami", "name": "Sami", "role": "Billing and invoices", "queue": "billing",
     "contain_start": 0.44, "contain_end": 0.61, "topics": ["Invoice copy", "Refund status", "Payment method"]},
    {"id": "huda", "name": "Huda", "role": "Appointments and visits", "queue": "support",
     "contain_start": 0.52, "contain_end": 0.69, "topics": ["Installation visit", "Technician visit", "Reschedule visit"]},
    {"id": "rayan", "name": "Rayan", "role": "Payment reminders, outbound", "queue": "billing",
     "contain_start": 0.63, "contain_end": 0.71, "topics": ["Payment reminder"]},
]

FIRST_EN = ["James", "Emma", "Olivia", "Liam", "Noah", "Sophia", "Ava", "Lucas", "Mia", "Ethan", "Chloe", "Ryan",
            "Anita", "Ravi", "Arjun", "Neha", "Maria", "Jose", "Angela", "Mark", "Paul", "Linda", "Susan", "Peter",
            "Hannah", "Ben", "Leah", "Nina", "Victor", "Irene", "Ali", "Hassan", "Sana", "Imran", "Ayesha", "Kiran"]
LAST_EN = ["Smith", "Brown", "Wilson", "Taylor", "Clark", "Patel", "Nair", "Iyer", "Pillai", "Santos", "Garcia",
           "Dsouza", "Fernando", "Khan", "Qureshi", "Hughes", "Murphy", "Kelly", "Evans", "Mendes", "Joseph", "Thomas"]
FIRST_AR = ["Ahmed", "Mohammed", "Khalid", "Abdullah", "Saeed", "Hamad", "Rashid", "Sultan", "Fatima", "Mariam",
            "Noura", "Shamma", "Latifa", "Alia", "Hind", "Reem", "Omar", "Yousef", "Majid", "Huda", "Asma", "Salem"]
LAST_AR = ["Al Mazrouei", "Al Ketbi", "Al Dhaheri", "Al Nuaimi", "Al Shamsi", "Al Falasi", "Al Marri", "Al Zaabi",
           "Al Kaabi", "Haddad", "Khoury", "Saleh", "Mansour", "Hamdan", "Al Ali", "Al Hosani", "Al Blooshi"]

PRODUCTS = [
    ("NW-TV-55Q", "55-inch QLED TV", 2499), ("NW-TV-65O", "65-inch OLED TV", 6999), ("NW-SB-300", "Soundbar 300", 899),
    ("NW-LP-14A", "Laptop Air 14", 3899), ("NW-LP-16P", "Laptop Pro 16", 7499), ("NW-PH-X2", "Phone X2 256 GB", 3299),
    ("NW-PH-L1", "Phone Lite 128 GB", 1299), ("NW-TB-11", "Tablet 11", 1799), ("NW-WT-S", "Smart watch S", 999),
    ("NW-EB-2", "Wireless earbuds 2", 549), ("NW-FR-600", "French-door fridge 600 L", 5499), ("NW-WM-9K", "Washer 9 kg", 2199),
    ("NW-DR-8K", "Dryer 8 kg", 1999), ("NW-DW-14", "Dishwasher 14 place", 2299), ("NW-AC-2T", "Split AC 2 ton", 3199),
    ("NW-AC-1T", "Split AC 1 ton", 1899), ("NW-MW-30", "Microwave 30 L", 499), ("NW-CF-E", "Espresso machine", 1299),
    ("NW-VC-R5", "Robot vacuum R5", 1499), ("NW-AF-6", "Air fryer 6 L", 399), ("NW-OV-60", "Built-in oven 60 cm", 2699),
    ("NW-MN-27", "27-inch monitor", 1199), ("NW-PR-L", "Laser printer", 799), ("NW-RT-6", "Wi-Fi 6 router", 449),
    ("NW-CM-4K", "Action camera 4K", 1399), ("NW-GC-5", "Game console 5", 2199), ("NW-SP-M", "Smart speaker mini", 249),
    ("NW-WH-ANC", "Noise-cancelling headphones", 1199), ("NW-IR-S", "Steam iron", 199), ("NW-KT-1", "Electric kettle", 149),
]

CITIES = ["Dubai Marina", "Jumeirah Village Circle", "Al Barsha", "Deira", "Business Bay", "Mirdif", "Al Nahda",
          "Abu Dhabi Al Reem", "Khalifa City", "Sharjah Al Majaz", "Ajman Al Nuaimiya", "Al Ain Town Centre"]

ORDER_STATUSES = [("delivered", 0.74), ("out_for_delivery", 0.05), ("shipped", 0.07), ("processing", 0.05),
                  ("cancelled", 0.04), ("returned", 0.05)]

# Knowledge base: (lang, title, tags, body)
KB = [
    ("en", "Returns within 15 days", ["returns", "policy"],
     "Unused items in their original box can be returned within 15 days of delivery for a full refund. Opened items "
     "can be returned within 15 days if they are faulty. Large appliances are collected from home at no charge; book "
     "the collection on the call. Refunds go back to the original payment method within 5 to 7 working days."),
    ("en", "Damaged on delivery", ["damaged", "delivery", "replacement"],
     "If an item arrives damaged, ask the customer for a photo by WhatsApp and raise a priority replacement. "
     "Replacements for damaged items ship within 48 hours and do not need the damaged item back first. Northwind Plus "
     "members get same-day replacement in Dubai and Sharjah."),
    ("en", "Delivery times", ["delivery", "orders"],
     "Standard delivery is 1 to 3 working days in Dubai, Sharjah and Ajman, and 2 to 4 working days elsewhere in the UAE. "
     "Express delivery (AED 25) arrives the same day for orders placed before 1 PM. Large appliances are delivered in a "
     "two-hour slot the customer chooses."),
    ("en", "Late delivery compensation", ["delivery", "compensation", "refund"],
     "Orders more than 48 hours late qualify for a refund of the delivery fee. Orders more than 5 days late also get a "
     "AED 50 voucher. Apply both from the order screen; no supervisor approval is needed."),
    ("en", "Changing the delivery address", ["delivery", "address", "orders"],
     "The address can be changed until the order is out for delivery. Verify the customer first (order number and the "
     "mobile number on the order). After dispatch, offer a new delivery slot instead."),
    ("en", "Warranty cover", ["warranty", "repairs"],
     "All products carry a one-year manufacturer warranty. Northwind Care extends cover to three years and includes "
     "accidental damage for phones, tablets and laptops. Warranty repairs are booked as a technician visit for large "
     "appliances and as a drop-off for small electronics."),
    ("en", "Booking a technician visit", ["technician", "installation", "appointments"],
     "Visits are available every day from 9 AM to 9 PM in three-hour windows. Installation of ACs, ovens and dishwashers "
     "is free with the purchase. The customer gets a WhatsApp reminder the day before and a live tracking link on the day."),
    ("en", "Installment plans", ["billing", "installments", "payment"],
     "Orders above AED 1,000 can be paid in 3, 6 or 12 monthly installments with participating bank cards at 0% interest. "
     "Installments are set up by the bank; Northwind cannot change a plan after the order ships."),
    ("en", "Duplicate charges", ["billing", "refund", "payment"],
     "A duplicate charge is usually a card authorisation that drops off within 7 days. If the bank statement shows two "
     "settled payments, refund the duplicate on the call (up to AED 5,000) and send the refund reference by e-mail."),
    ("en", "Invoice copies", ["billing", "invoice"],
     "Tax invoices are in the customer's account under Orders. To send a copy, verify the customer and send it to the "
     "e-mail on the account. Corporate customers can ask for a monthly consolidated invoice through the VIP desk."),
    ("en", "Refund timelines", ["refund", "billing"],
     "Card refunds take 5 to 7 working days, Apple Pay and Google Pay 3 to 5 days, and store credit is instant. Cash on "
     "delivery orders are refunded by bank transfer within 7 working days after the customer sends their IBAN."),
    ("en", "Price match promise", ["sales", "promotion"],
     "Northwind matches the price of an identical item in stock at a UAE retailer's own website within 7 days of "
     "purchase. The difference goes back as store credit or to the card."),
    ("en", "Northwind Plus membership", ["vip", "membership"],
     "Northwind Plus costs AED 199 a year and includes free express delivery, same-day replacements, a dedicated VIP desk "
     "line and 5% back in store credit. Members are routed to the VIP desk automatically."),
    ("en", "Trade-in program", ["sales", "trade-in"],
     "Customers can trade in phones, tablets and laptops in working condition. The trade-in value is quoted on the call "
     "from the model and condition, and is paid as an instant discount on the new device."),
    ("en", "Corporate and bulk orders", ["sales", "corporate", "vip"],
     "Orders of 10 or more units get a quote within one working day with tiered pricing. Corporate accounts can pay by "
     "invoice with 30-day terms after a credit check."),
    ("en", "Opening hours", ["hours", "contact"],
     "The contact center is open every day from 8 AM to 10 PM. Noor, the AI assistant, answers order and delivery "
     "questions around the clock on the phone and on WhatsApp."),
    ("en", "Verifying a caller", ["security", "verification"],
     "Before sharing order details or changing anything, verify the caller with the order number and the last four "
     "digits of the mobile number on the order, or with a one-time code sent by SMS."),
    ("en", "Missing item in a delivery", ["delivery", "orders", "missing"],
     "If a multi-item order arrives incomplete, check whether the item ships separately (the order screen shows split "
     "shipments). If not, raise a missing-item case; it is resolved within 2 working days."),
    ("en", "Account access and passwords", ["account", "login"],
     "Customers reset their password from the sign-in page. If the e-mail on the account no longer works, verify them "
     "and update it; the change is confirmed by SMS to the mobile on the account."),
    ("en", "Promotions this season", ["sales", "promotion"],
     "Winter sale: up to 25% off TVs and soundbars, free installation on ACs, and double Plus credit on laptops until "
     "the end of the month."),
    ("ar", "استرجاع المنتجات خلال 15 يوماً", ["returns", "policy"],
     "يمكن إرجاع المنتجات غير المستخدمة في علبتها الأصلية خلال 15 يوماً من التوصيل مع استرداد كامل المبلغ. يعاد المبلغ إلى وسيلة الدفع الأصلية خلال 5 إلى 7 أيام عمل."),
    ("ar", "مواعيد التوصيل", ["delivery", "orders"],
     "التوصيل العادي من يوم إلى 3 أيام عمل في دبي والشارقة وعجمان. التوصيل السريع (25 درهماً) في نفس اليوم للطلبات قبل الساعة الواحدة ظهراً."),
    ("ar", "تعويض التأخير في التوصيل", ["delivery", "compensation"],
     "الطلبات المتأخرة أكثر من 48 ساعة تستحق استرداد رسوم التوصيل، والمتأخرة أكثر من 5 أيام تحصل أيضاً على قسيمة بقيمة 50 درهماً."),
    ("ar", "الضمان", ["warranty"],
     "جميع المنتجات مشمولة بضمان المصنع لمدة سنة. برنامج نورثويند كير يمدد التغطية إلى ثلاث سنوات."),
    ("ar", "خطط التقسيط", ["billing", "installments"],
     "يمكن تقسيط الطلبات التي تزيد على 1000 درهم على 3 أو 6 أو 12 شهراً بدون فوائد مع بطاقات البنوك المشاركة."),
    ("ar", "مواعيد استرداد المبالغ", ["refund", "billing"],
     "استرداد البطاقات يستغرق من 5 إلى 7 أيام عمل، ورصيد المتجر فوري."),
    ("ar", "حجز زيارة فني", ["technician", "appointments"],
     "الزيارات متاحة يومياً من 9 صباحاً إلى 9 مساءً، والتركيب مجاني مع الشراء."),
    ("ar", "ساعات العمل", ["hours", "contact"],
     "مركز الاتصال مفتوح يومياً من 8 صباحاً إلى 10 مساءً، ونور المساعدة الذكية تجيب على مدار الساعة."),
]

# Message threads for chat / WhatsApp / e-mail: topic -> list of (author, en, ar). {o} = order id, {n} = first name.
THREADS = {
    "Where is my order": [("customer", "Hi, where is my order {o}?", "مرحبا، أين طلبي {o}؟"),
                          ("bot", "Order {o} is out for delivery and should arrive today before 6 PM.", "الطلب {o} في الطريق وسيصل اليوم قبل الساعة 6 مساءً."),
                          ("customer", "Great, thanks!", "شكراً جزيلاً")],
    "Delivery delay": [("customer", "My order {o} was supposed to arrive two days ago.", "طلبي {o} كان مفروض يوصل قبل يومين."),
                       ("agent", "Sorry about the delay, {n}. It is with the courier and arrives tomorrow morning. I have refunded the delivery fee.", "نعتذر عن التأخير يا {n}. الطلب مع شركة التوصيل وسيصل غداً صباحاً، وقمنا باسترداد رسوم التوصيل."),
                       ("customer", "OK, thank you.", "تمام، شكراً")],
    "Damaged item": [("customer", "The TV from order {o} arrived with a cracked screen.", "التلفزيون من الطلب {o} وصل والشاشة مكسورة."),
                     ("agent", "I'm sorry, {n}. Could you send a photo? I will arrange a replacement right away.", "آسفون يا {n}. هل يمكنك إرسال صورة؟ سنرتب الاستبدال فوراً."),
                     ("customer", "Sent.", "تم الإرسال"),
                     ("agent", "Thanks. The replacement ships within 48 hours and the courier collects the damaged one.", "شكراً. سيتم شحن البديل خلال 48 ساعة.")],
    "Invoice copy": [("customer", "Can I get the tax invoice for order {o}?", "أحتاج الفاتورة الضريبية للطلب {o}"),
                     ("bot", "I have sent the invoice for {o} to the e-mail on your account.", "أرسلت فاتورة الطلب {o} إلى بريدك الإلكتروني.")],
    "Refund status": [("customer", "When will I get the refund for {o}?", "متى سيصلني استرداد مبلغ الطلب {o}؟"),
                      ("agent", "The refund was issued yesterday. Card refunds take 5 to 7 working days.", "تم إصدار الاسترداد أمس، ويستغرق من 5 إلى 7 أيام عمل."),
                      ("customer", "Thanks.", "شكراً")],
    "Product question": [("customer", "Does the Laptop Pro 16 come with an Arabic keyboard?", "هل يأتي اللابتوب برو 16 بلوحة مفاتيح عربية؟"),
                         ("agent", "Yes, every laptop we sell has an English and Arabic keyboard.", "نعم، جميع الأجهزة بلوحة مفاتيح عربية وإنجليزية."),
                         ("customer", "Perfect, I'll order it.", "ممتاز، سأطلبه")],
    "Return request": [("customer", "I'd like to return the earbuds from order {o}.", "أريد إرجاع السماعات من الطلب {o}"),
                       ("agent", "No problem, {n}. I've booked a free collection for tomorrow; the refund follows once they arrive.", "لا مشكلة يا {n}. حجزنا استلاماً مجانياً غداً.")],
    "Installation visit": [("customer", "I need the AC from order {o} installed.", "أحتاج تركيب المكيف من الطلب {o}"),
                           ("bot", "I can book a visit. Tomorrow 9 AM to 12 PM or 3 PM to 6 PM?", "يمكنني حجز زيارة. غداً من 9 إلى 12 أو من 3 إلى 6؟"),
                           ("customer", "3 to 6 please.", "من 3 إلى 6 لو سمحت"),
                           ("bot", "Booked. The technician will message you on the day.", "تم الحجز. سيتواصل معك الفني يوم الزيارة.")],
}
THREAD_FOR_QUEUE = {
    "support": ["Damaged item", "Return request", "Delivery delay", "Product question"],
    "sales": ["Product question"],
    "billing": ["Invoice copy", "Refund status"],
    "arabic": ["Delivery delay", "Refund status", "Damaged item"],
    "orders": ["Where is my order", "Delivery delay"],
    "vip": ["Damaged item", "Product question"],
}

SUMMARY = {
    "Damaged item": "Customer received a damaged item. Agent asked for a photo and arranged a priority replacement within 48 hours.",
    "Return request": "Customer asked to return an item within 15 days. Agent booked a free collection; refund follows on arrival.",
    "Delivery delay": "Order arrived late. Agent confirmed the new delivery date and refunded the delivery fee.",
    "Warranty claim": "Customer reported a fault under warranty. Agent booked a technician visit.",
    "Product setup": "Customer needed help setting up a new device. Agent walked them through it; resolved on the call.",
    "Account access": "Customer could not sign in. Agent verified them and updated the e-mail on the account.",
    "New order": "Customer placed a new order with express delivery.",
    "Bulk quote": "Business customer asked for a quote for 20 units. Agent promised a tiered quote within one working day.",
    "Product question": "Customer compared two models. Agent explained the differences and sent links by WhatsApp.",
    "Promotion": "Customer asked about the winter sale. Agent applied the offer to the order.",
    "Trade-in": "Customer traded in an old phone. Agent quoted the value and applied it as a discount.",
    "Invoice copy": "Customer asked for a tax invoice. Agent sent it to the e-mail on the account.",
    "Duplicate charge": "Customer saw two charges. Agent confirmed a duplicate settlement and refunded it on the call.",
    "Refund status": "Customer asked about a refund. Agent confirmed it was issued and explained the 5 to 7 day timeline.",
    "Installment plan": "Customer asked to split a payment. Agent explained the 0% bank installment plans.",
    "Payment method": "Customer wanted to change the payment card for a pending order. Agent sent a secure payment link.",
    "Where is my order": "Customer asked for an order status. Order is out for delivery and arrives today.",
    "Change delivery address": "Customer moved. Agent verified them and changed the delivery address before dispatch.",
    "Delivery slot": "Customer chose a new two-hour delivery slot for a large appliance.",
    "Missing item": "One item of a split shipment had not arrived. Agent confirmed it ships separately tomorrow.",
    "Corporate order": "Corporate account placed a repeat order on 30-day invoice terms.",
    "Priority replacement": "Northwind Plus member got a same-day replacement for a faulty phone.",
    "Account review": "VIP account review: agent renewed Northwind Plus and applied the loyalty credit.",
}
