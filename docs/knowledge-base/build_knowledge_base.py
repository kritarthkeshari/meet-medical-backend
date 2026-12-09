"""
Builds "Docnity Health Knowledge Base" (a PDF for the AI assistant's knowledge
base). Edit the content below and re-run:

    python docs/knowledge-base/build_knowledge_base.py

Writing rules, so retrieval works well:
- Every paragraph names its topic ("Fever in adults - ..."), because the AI
  reads paragraphs in isolation.
- Only services that exist in the live catalogue are named.
- No prices, cities, timings or policies: those come from the app and catalogue.
"""
from pathlib import Path

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import (
    KeepTogether, PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle,
)

OUT = Path(__file__).with_name("Docnity_Health_Knowledge_Base.pdf")
TEAL = colors.HexColor("#007A78")
INK = colors.HexColor("#1E293B")
MUTED = colors.HexColor("#64748B")
RED = colors.HexColor("#B91C1C")

base = getSampleStyleSheet()
S = {
    "title": ParagraphStyle("t", parent=base["Title"], textColor=TEAL, fontSize=24, leading=30, alignment=TA_LEFT),
    "sub": ParagraphStyle("s", parent=base["Normal"], textColor=MUTED, fontSize=11, leading=16),
    "h1": ParagraphStyle("h1", parent=base["Heading1"], textColor=TEAL, fontSize=17, leading=22, spaceBefore=6, spaceAfter=8),
    "h2": ParagraphStyle("h2", parent=base["Heading2"], textColor=INK, fontSize=13, leading=17, spaceBefore=10, spaceAfter=4),
    "body": ParagraphStyle("b", parent=base["Normal"], textColor=INK, fontSize=10, leading=14.5, spaceAfter=5),
    "label": ParagraphStyle("l", parent=base["Normal"], textColor=TEAL, fontSize=10, leading=14, fontName="Helvetica-Bold", spaceBefore=3),
    "bullet": ParagraphStyle("bl", parent=base["Normal"], textColor=INK, fontSize=10, leading=14, leftIndent=12, bulletIndent=2, spaceAfter=1),
    "alert": ParagraphStyle("a", parent=base["Normal"], textColor=RED, fontSize=10, leading=14.5, spaceAfter=5),
    "cell": ParagraphStyle("c", parent=base["Normal"], textColor=INK, fontSize=9, leading=12),
    "cellh": ParagraphStyle("ch", parent=base["Normal"], textColor=colors.white, fontSize=9, leading=12, fontName="Helvetica-Bold"),
}

story = []


def p(text, style="body"):
    story.append(Paragraph(text, S[style]))


def bullets(items):
    for item in items:
        story.append(Paragraph(item, S["bullet"], bulletText="•"))


def table(rows, widths):
    data = [[Paragraph(c, S["cellh"]) for c in rows[0]]] + [[Paragraph(c, S["cell"]) for c in r] for r in rows[1:]]
    t = Table(data, colWidths=widths, repeatRows=1)
    t.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), TEAL),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#CBD5E1")),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#F0FDFA")]),
        ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ]))
    story.append(t)
    story.append(Spacer(1, 6))


def guide(name, intro, causes, ask, care, doctor, emergency, services):
    """One symptom guide. Every paragraph repeats the topic name for retrieval."""
    p(name, "h2")
    p(f"<b>{name} - overview.</b> {intro}")
    p(f"{name} - common causes", "label")
    bullets(causes)
    p(f"{name} - questions to ask the patient", "label")
    bullets(ask)
    p(f"{name} - safe self-care at home", "label")
    bullets(care)
    p(f"{name} - when to see a doctor", "label")
    bullets(doctor)
    p(f"{name} - emergency signs (call 112 or 108 now)", "label")
    bullets(emergency)
    p(f"{name} - Docnity services that can help", "label")
    bullets(services)


# ─────────────────────────────────────────────────────────────────────────────
# Cover and purpose
# ─────────────────────────────────────────────────────────────────────────────
p("Docnity Health Knowledge Base", "title")
p("Symptom guidance, red flags and service matching for the Docnity AI health assistant. Version 1.0, November 2026.", "sub")
story.append(Spacer(1, 10))
p("About this document", "h1")
p("<b>Purpose of the Docnity Health Knowledge Base.</b> This document gives the Docnity AI assistant verified, conservative guidance for common health concerns that patients raise in the Docnity app. It explains likely causes in plain language, the questions worth asking, safe self-care, the warning signs that need a doctor or emergency care, and which Docnity service best fits the concern.")
p("<b>How the Docnity AI assistant should use this knowledge.</b> The assistant never diagnoses. It describes possibilities (\"common causes include\"), asks one or two questions at a time, and after a short conversation suggests the most suitable Docnity service. Whenever an emergency sign is present it stops asking questions and tells the patient to call 112 (national emergency number) or 108 (ambulance) or go to the nearest hospital emergency department.")
p("<b>Medicine safety rules for the Docnity AI assistant.</b> The assistant does not prescribe prescription-only medicines and does not give doses for them. It may mention common over-the-counter options such as paracetamol for fever or pain only in general terms, and must tell the patient to follow the pack instructions or a pharmacist's or doctor's advice, and to check with a doctor first for babies and young children, pregnancy, breastfeeding, liver or kidney disease, or when already taking other medicines. Antibiotics should never be suggested without a doctor.")
p("<b>Patients who need extra caution.</b> Infants under 3 months, pregnant women, adults over 65, people with diabetes, heart, lung, kidney or liver disease, people with weak immunity (for example on chemotherapy or steroids) and bedridden patients should be advised to see a doctor sooner, even for symptoms that are usually mild.")

# ─────────────────────────────────────────────────────────────────────────────
# Emergencies
# ─────────────────────────────────────────────────────────────────────────────
story.append(PageBreak())
p("Emergency red flags", "h1")
p("<b>Emergency red flags - what to tell the patient.</b> If any of the signs below are present, the patient should call 112 or 108 now, or go to the nearest hospital emergency department. Docnity home visits are not a substitute for emergency care. Do not drive yourself if unwell, keep someone with you, and do not wait to see if it settles.", "alert")
table([
    ["Body system", "Emergency signs"],
    ["Heart", "Chest pain, pressure or tightness, especially spreading to the arm, jaw or back, or with sweating, nausea or breathlessness. Fainting with palpitations."],
    ["Breathing", "Severe breathlessness, unable to speak in full sentences, blue or grey lips, noisy breathing, choking."],
    ["Brain and nerves", "Face drooping, arm or leg weakness, slurred speech, sudden confusion, sudden severe headache ('worst ever'), a seizure, or not waking up properly."],
    ["Bleeding and injury", "Heavy bleeding that does not stop with 10 minutes of firm pressure, a head injury with vomiting or drowsiness, a suspected broken bone with deformity, major burns, electric shock, snake bite."],
    ["Allergy", "Swelling of the lips, tongue or throat, difficulty breathing or swallowing, widespread hives with dizziness (anaphylaxis)."],
    ["Stomach and gut", "Vomiting blood or material like coffee grounds, black tarry stools, severe abdominal pain with a hard belly, unable to keep any fluids down with signs of dehydration."],
    ["Fever", "Fever with a stiff neck, a rash that does not fade when pressed, confusion, fits, or severe drowsiness. Any fever in a baby under 3 months."],
    ["Poisoning", "Swallowed poison, pesticide, bleach, acid or too many tablets (overdose), even if the person feels fine now."],
    ["Mental health", "Thoughts of suicide or self-harm, or risk to someone else. Tele-MANAS helpline 14416 (free, 24x7). In immediate danger call 112."],
    ["Pregnancy", "Heavy vaginal bleeding, severe abdominal pain, fits, severe headache with blurred vision, or baby moving much less than usual."],
], [38 * mm, 132 * mm])

# ─────────────────────────────────────────────────────────────────────────────
# Services directory
# ─────────────────────────────────────────────────────────────────────────────
story.append(PageBreak())
p("Docnity services directory", "h1")
p("<b>Docnity services - overview.</b> Docnity offers doctor consultations by speciality, nursing procedures at home, long-term home care, caretakers, physiotherapy at home and lab tests with home sample collection. Patients book from the Services tab in the app. Prices, availability and timings are shown in the app at booking.")
p("Doctor consultations (by speciality)", "h2")
table([
    ["Speciality", "Choose it for"],
    ["General Physician", "The first doctor for most adult concerns: fever, cough and cold, sore throat, body ache, headache, stomach upset, diarrhoea, urinary burning, fatigue, BP and sugar follow-up, minor infections, and any concern where the patient is unsure whom to see."],
    ["Paediatrician", "Children and babies: fever, cough, diarrhoea, rashes, poor feeding, growth and development, vaccination questions."],
    ["Gynaecologist", "Periods (painful, heavy, irregular, missed), vaginal discharge or itching, pregnancy and pregnancy symptoms, PCOS, menopause, fertility questions."],
    ["Dermatologist", "Skin, hair and nails: rashes, itching, acne, fungal infections, eczema, psoriasis, hair fall, skin allergies, pigmentation."],
    ["Orthopaedic", "Bones, joints and muscles: knee, back, neck and shoulder pain, sprains, suspected fractures (non-emergency), arthritis, sports injuries."],
    ["Cardiologist", "Heart concerns once emergencies are ruled out: high blood pressure that is hard to control, palpitations, known heart disease follow-up, high cholesterol with risk factors, breathlessness on exertion."],
], [38 * mm, 132 * mm])
p("Home nursing (quick visits)", "h2")
table([
    ["Service", "Use it for"],
    ["Injection At Home", "Injections a doctor has already prescribed (for example antibiotics, vitamin B12, insulin teaching)."],
    ["IV Therapy at Home", "Intravenous fluids or medicines prescribed by a doctor, for patients stable enough to be treated at home."],
    ["IVF Injection at Home", "Fertility-treatment injections prescribed by the patient's fertility specialist."],
    ["Wound Dressing at Home", "Cleaning and dressing surgical wounds, cuts, ulcers and bedsores, and checking them for infection."],
    ["Catheterization at Home", "Inserting, changing or caring for a urinary catheter as advised by a doctor."],
    ["Vaccination at Home", "Vaccines for children and adults as per schedule or doctor's advice."],
], [48 * mm, 122 * mm])
p("Long-term home care and caretakers", "h2")
table([
    ["Service", "Use it for"],
    ["Elderly Care", "Ongoing nursing support for older adults: medicines, vitals, mobility, hygiene and monitoring."],
    ["Bedridden Patient Care", "Patients who cannot leave bed: turning to prevent bedsores, feeding support, hygiene, catheter and skin care."],
    ["Chronic Illness Care", "Long-term conditions such as diabetes, heart failure, COPD, kidney disease or stroke recovery that need regular nursing."],
    ["Dementia Care", "People with memory loss or dementia: supervision, routine, safety, medicines and support for the family."],
    ["Palliative Care", "Comfort-focused care for serious or terminal illness: symptom relief, dignity and family support at home."],
    ["Elderly Caretaker", "Non-medical daily help for an older person: companionship, bathing, feeding, walking and reminders."],
    ["Patient Attendant", "An attendant to support a patient at home or during recovery with daily activities."],
], [48 * mm, 122 * mm])
p("Physiotherapy at home", "h2")
table([
    ["Service", "Use it for"],
    ["Orthopaedic Physiotherapy", "Back, neck, knee and shoulder pain, arthritis, stiffness and posture problems."],
    ["Sports Injury Physiotherapy", "Sprains, strains, ligament injuries and return to sport."],
    ["Post-Surgery Physiotherapy", "Rehabilitation after knee or hip replacement, fracture surgery, spine surgery and other operations."],
    ["Neuro Physiotherapy", "Recovery after stroke, Parkinson's disease, spinal cord or nerve injury, balance problems."],
], [48 * mm, 122 * mm])
p("Lab tests at home", "h2")
table([
    ["Test", "Useful for", "Fasting"],
    ["Fever Panel - Basic", "Fever lasting 3 days or more, to look for infection (a doctor decides which tests are needed).", "No fasting"],
    ["Respiratory Health Panel", "Persistent cough, breathlessness or repeated chest infections, as advised by a doctor.", "No fasting"],
    ["Allergy Screening - Basic", "Recurrent sneezing, hives or suspected allergies.", "No fasting"],
    ["HbA1c (Glycated Haemoglobin)", "Average blood sugar over about 3 months; diabetes screening and follow-up.", "No fasting"],
    ["Diabetes Screening Panel", "Suspected or known diabetes: excess thirst, frequent urination, family history.", "10-12 hrs"],
    ["Thyroid Profile - Total (T3, T4, TSH)", "Tiredness, weight change, hair fall, feeling cold or hot, irregular periods.", "No fasting"],
    ["Lipid Profile", "Cholesterol check, heart risk assessment.", "10-12 hrs"],
    ["Kidney Function Test (KFT)", "Diabetes, high BP, swelling of feet, urine changes, medicine monitoring.", "8-10 hrs"],
    ["Liver Function Test (LFT)", "Jaundice, alcohol use, fatty liver, medicine monitoring.", "8-10 hrs"],
    ["Vitamin B12", "Tiredness, tingling or numbness, vegetarian diet, long-term metformin use.", "No fasting"],
    ["Vitamin D (25-OH)", "Bone and muscle aches, low sunlight exposure, fatigue.", "No fasting"],
    ["Arthritis Panel", "Joint pain and swelling, morning stiffness.", "No fasting"],
    ["Full Body Checkup - Essential", "Routine yearly health check for adults.", "10-12 hrs"],
    ["Full Body Checkup - Advanced", "A broader routine health check.", "10-12 hrs"],
    ["Men's Health Checkup", "Routine check designed for men.", "10-12 hrs"],
    ["Women's Health Checkup", "Routine check designed for women.", "10-12 hrs"],
    ["Senior Citizen Health Checkup", "Routine check for adults over 60.", "10-12 hrs"],
    ["Child Health Checkup", "Routine check for children.", "No fasting"],
], [55 * mm, 92 * mm, 23 * mm])
p("<b>Lab test fasting - general advice.</b> For tests that need fasting, the patient should not eat for the stated hours before the sample; plain water is usually allowed. Regular medicines should not be stopped without asking a doctor. Diabetic patients should ask their doctor before fasting to avoid low sugar.")

# ─────────────────────────────────────────────────────────────────────────────
# Symptom guides
# ─────────────────────────────────────────────────────────────────────────────
story.append(PageBreak())
p("Symptom guides", "h1")
p("<b>How to use the symptom guides.</b> Each guide lists common causes, the most useful questions, safe self-care, when to see a doctor, emergency signs, and the Docnity services that fit. Ask only one or two questions at a time and move to a suggestion within two or three replies.")

guide(
    "Fever in adults",
    "Fever means a body temperature of 100.4°F (38°C) or higher. It is usually the body's response to an infection and most fevers caused by viruses settle within 2 to 3 days. In India, dengue, malaria and typhoid should be considered when fever lasts longer or comes with specific symptoms.",
    ["Viral infections such as common cold, flu and viral fever", "Throat, chest, urine or skin infections", "Seasonal infections: dengue, malaria, typhoid, chikungunya (especially in and after the monsoon)", "COVID-19 and other respiratory viruses", "Less often: inflammation, medicine reactions, heat exhaustion"],
    ["How long have you had the fever, and how high has it been?", "Any other symptoms: cough, sore throat, body ache, headache, rash, burning urine, loose motions, vomiting?", "Age, pregnancy, and any long-term illness such as diabetes or heart disease?", "Any medicines already taken, and did the fever come down with them?", "Any recent travel, or others at home or work with fever?"],
    ["Rest and drink plenty of fluids: water, ORS, soups, coconut water", "Wear light clothing; sponge with lukewarm (not cold) water if uncomfortable", "Paracetamol can reduce fever and aches; follow the pack instructions and do not exceed the daily limit", "Avoid ibuprofen, aspirin and other painkillers until dengue has been ruled out, because they can worsen bleeding in dengue", "Check the temperature two or three times a day and note it down"],
    ["Fever lasting more than 3 days, or above 103°F (39.4°C)", "Fever that returns after settling, or comes with chills and shivering", "Fever with a rash, severe body or joint pain, or pain behind the eyes (possible dengue)", "Fever with burning urine, ear pain, sinus pain or a productive cough", "Any fever in pregnancy, in older adults, or in people with diabetes, heart, kidney or lung disease or weak immunity"],
    ["Stiff neck, confusion, fits or extreme drowsiness", "Difficulty breathing or chest pain", "Bleeding from the gums or nose, blood in vomit or stools, or severe stomach pain (dengue warning signs)", "Unable to drink, passing very little urine, fainting"],
    ["General Physician consultation for assessment of the fever", "Fever Panel - Basic lab test when fever lasts 3 days or more, if the doctor advises", "IV Therapy at Home if a doctor prescribes fluids for dehydration and the patient is stable", "Paediatrician consultation if the patient is a child"],
)

guide(
    "Fever in children",
    "Fever in children is common and usually caused by viral infections. How the child looks and behaves matters more than the exact number on the thermometer. Babies under 3 months with any fever need a doctor urgently.",
    ["Viral infections of the nose, throat and chest", "Ear infections, throat infections, urine infections", "Diarrhoeal infections", "Dengue, malaria or typhoid in endemic seasons", "Mild fever for a day or two after vaccination"],
    ["How old is the child, and what is the temperature?", "How long has the fever been present?", "Is the child drinking, feeding and passing urine normally?", "Is the child active and playful between fevers, or very sleepy and irritable?", "Any rash, cough, ear pulling, vomiting or loose motions?"],
    ["Give plenty of fluids; continue breastfeeding for babies", "Dress the child lightly; do not wrap in blankets", "Paracetamol syrup can be used for comfort at the dose for the child's weight as written on the pack or advised by a doctor", "Never give aspirin to children", "Let the child rest; school or daycare can wait until they are fever-free"],
    ["Fever for more than 2 days in a child, or more than 1 day in a child under 2 years", "Ear pain, burning urine, persistent cough or a rash", "Reduced feeding or fewer wet nappies", "The child seems unwell even when the fever comes down", "Repeated fevers"],
    ["Any fever in a baby under 3 months", "A fit (febrile seizure), unusual drowsiness or difficulty waking", "A rash that does not fade when a glass is pressed on it", "Fast or difficult breathing, blue lips", "Signs of dehydration: no urine for 8 hours, sunken eyes, no tears"],
    ["Paediatrician consultation", "Child Health Checkup for routine assessment once the illness has passed", "Vaccination at Home to keep vaccines on schedule"],
)

guide(
    "Cough and cold",
    "Most coughs and colds are caused by viruses and get better on their own within 7 to 10 days, although a cough can linger for up to 3 weeks. Antibiotics do not help viral colds.",
    ["Common cold and flu viruses", "Allergies, dust and pollution", "Post-nasal drip from a blocked nose or sinuses", "Asthma, acid reflux, smoking", "Less often: pneumonia, tuberculosis (cough over 2 to 3 weeks), whooping cough"],
    ["How long have you had the cough, and is it dry or bringing up phlegm?", "What colour is the phlegm, and is there any blood?", "Any fever, breathlessness, wheezing or chest pain?", "Do you smoke, or have asthma or another lung condition?", "Is it worse at night or after eating?"],
    ["Warm fluids, honey in warm water (not for babies under 1 year), steam inhalation", "Salt-water gargles for an irritated throat", "Rest and avoid smoke and dust", "Saline nasal drops for a blocked nose", "Cover coughs and wash hands to protect others"],
    ["Cough lasting more than 3 weeks", "Fever with cough lasting more than 3 days", "Yellow-green phlegm with fever, or chest pain when breathing", "Wheezing or a feeling of chest tightness", "Weight loss or night sweats with a long cough"],
    ["Severe breathlessness or blue lips", "Coughing up blood", "Chest pain with breathing difficulty", "Drowsiness or confusion"],
    ["General Physician consultation", "Respiratory Health Panel lab test for a persistent cough, if a doctor advises", "Allergy Screening - Basic for repeated sneezing and cough with allergy triggers", "Paediatrician consultation for children"],
)

guide(
    "Sore throat",
    "A sore throat is usually caused by a virus and gets better within a week. Some throat infections are bacterial and need a doctor's assessment.",
    ["Viral infections with cold or flu", "Bacterial tonsillitis (strep throat)", "Dry air, shouting, smoking, acid reflux", "Allergies with post-nasal drip"],
    ["How long has it been sore, and can you swallow food and drinks?", "Any fever, white patches on the tonsils or swollen neck glands?", "Any cough or blocked nose?", "Any difficulty opening the mouth or breathing?"],
    ["Warm salt-water gargles several times a day", "Warm fluids, honey, lozenges for adults", "Paracetamol for pain as per the pack", "Rest the voice"],
    ["Sore throat lasting more than a week", "High fever with white patches and swollen glands but no cough", "Repeated throat infections", "A sore throat in someone with weak immunity"],
    ["Difficulty breathing, drooling or unable to swallow saliva", "Unable to open the mouth, or a swelling on one side of the throat", "Muffled voice with severe pain"],
    ["General Physician consultation", "Paediatrician consultation for children"],
)

guide(
    "Headache",
    "Most headaches are tension-type headaches or migraines and are not dangerous. A sudden, severe or unusual headache needs urgent care.",
    ["Tension headache from stress, poor sleep, posture or screen time", "Migraine, often one-sided with nausea and light sensitivity", "Dehydration, skipped meals, caffeine withdrawal", "Sinus infection, fever, eye strain", "High blood pressure (usually only when very high)"],
    ["Where is the pain, and what does it feel like (tight band, throbbing, one-sided)?", "How did it start: gradually or suddenly at full strength?", "Any fever, vomiting, vision changes, weakness or numbness?", "How often do you get headaches, and what helps?", "Have you checked your blood pressure?"],
    ["Rest in a quiet, dark room and drink water", "Regular meals and sleep, fewer screens", "Paracetamol as per the pack for occasional headaches", "Avoid taking painkillers on more than a few days a week, as frequent use can cause rebound headaches", "Check blood pressure if a machine is available"],
    ["Headaches becoming more frequent or severe", "Headaches that wake you from sleep or are worse in the morning with vomiting", "Headache with high blood pressure readings", "New headaches after age 50", "Headaches that need painkillers most days"],
    ["Sudden, severe 'worst ever' headache", "Headache with stiff neck and fever, confusion or a rash", "Headache after a head injury", "Headache with weakness, face drooping, speech or vision problems", "Headache in pregnancy with swelling and blurred vision"],
    ["General Physician consultation", "Cardiologist consultation if headaches come with persistently high blood pressure"],
)

guide(
    "Stomach pain",
    "Stomach (abdominal) pain has many causes, from indigestion and gas to infections and conditions needing surgery. Where the pain is and how it behaves help decide urgency.",
    ["Indigestion, acidity and gas", "Gastroenteritis (stomach infection) with loose motions or vomiting", "Constipation", "Urine infection or kidney stones (pain in the side or back)", "Period pain; in women of child-bearing age also consider pregnancy", "Appendicitis, gallstones or pancreatitis (need urgent care)"],
    ["Where exactly is the pain, and did it start suddenly?", "Is it constant or does it come and go?", "Any vomiting, loose motions, constipation, fever or burning urine?", "For women: when was your last period, and could you be pregnant?", "What have you eaten recently, and does food make it better or worse?"],
    ["Small, light meals; avoid spicy, oily food, alcohol and smoking", "Sip water or ORS if there is vomiting or diarrhoea", "A warm compress can ease cramps", "Avoid painkillers like ibuprofen for stomach pain, as they can irritate the stomach"],
    ["Pain lasting more than a day or two, or keeps coming back", "Pain with fever, burning urine or blood in urine", "Heartburn more than twice a week", "Weight loss, poor appetite or difficulty swallowing", "Pain in pregnancy"],
    ["Severe pain, a hard and tender belly, or pain that makes it hard to move", "Pain moving to the lower right side with fever and vomiting (possible appendicitis)", "Vomiting blood or black stools", "Pain with fainting, or severe pain in pregnancy", "Unable to pass stools or gas with a swollen belly and vomiting"],
    ["General Physician consultation", "Gynaecologist consultation for lower abdominal pain linked to periods or pregnancy", "Liver Function Test (LFT) if a doctor suspects a liver or gallbladder cause"],
)

guide(
    "Diarrhoea and vomiting",
    "Loose motions and vomiting are usually caused by a stomach infection or food poisoning and settle within a few days. The main danger is dehydration, especially in children and older adults.",
    ["Viral gastroenteritis", "Food poisoning or contaminated water", "Bacterial or parasitic infections, including typhoid and cholera", "Medicines such as antibiotics", "Food intolerance"],
    ["How many times have you had loose motions or vomited today?", "Is there blood or mucus in the stools?", "Are you able to keep fluids down and passing urine normally?", "Any fever or severe stomach pain?", "Are others who ate the same food also unwell?"],
    ["Drink ORS (oral rehydration solution) in small, frequent sips after each loose motion", "Continue eating light food: rice, curd, banana, khichdi, toast", "Continue breastfeeding babies", "Wash hands with soap, especially before eating and after the toilet", "Avoid anti-diarrhoea tablets in children, and in adults with fever or blood in stools, unless a doctor advises"],
    ["Diarrhoea lasting more than 2 days in adults or 1 day in children", "Blood in the stools or high fever", "Vomiting for more than 24 hours", "Older adults, pregnant women or people with long-term illness"],
    ["Signs of severe dehydration: very little or no urine, dizziness on standing, very dry mouth, sunken eyes", "Unable to keep any fluids down", "Confusion or extreme drowsiness", "Severe stomach pain"],
    ["General Physician consultation", "Paediatrician consultation for children", "IV Therapy at Home if a doctor prescribes intravenous fluids and the patient is stable enough to stay home"],
)

guide(
    "Dengue, malaria and typhoid",
    "These infections are common in India, especially during and after the monsoon. They cannot be told apart reliably without a doctor and blood tests, so persistent fever needs a medical assessment.",
    ["Dengue: high fever, severe body and joint pain, pain behind the eyes, headache, rash; spread by mosquito bites", "Malaria: fever with chills and shivering, often coming and going, sweating; spread by mosquito bites", "Typhoid: fever that rises over several days, stomach pain, weakness, sometimes constipation or diarrhoea; spread by contaminated food and water"],
    ["How many days has the fever lasted, and does it come with chills?", "Any rash, pain behind the eyes, joint pain or bleeding?", "Any stomach pain, vomiting or loose motions?", "Are there cases in the neighbourhood or recent travel?"],
    ["Rest and plenty of fluids; ORS helps prevent dehydration", "Paracetamol for fever; avoid ibuprofen and aspirin until dengue is ruled out", "Prevent mosquito bites: nets, repellents, full sleeves, remove standing water", "Drink boiled or purified water and eat freshly cooked food"],
    ["Any fever lasting more than 2 to 3 days during the monsoon season", "Fever with chills, rash, severe body pain or stomach pain", "Platelet or blood tests advised by a doctor should be done promptly"],
    ["Dengue warning signs: severe stomach pain, repeated vomiting, bleeding gums or nose, blood in vomit or stools, extreme tiredness or restlessness, cold clammy skin", "Confusion, fits or yellowing of the eyes with fever", "Very little urine or fainting"],
    ["General Physician consultation", "Fever Panel - Basic lab test when advised by the doctor", "IV Therapy at Home if prescribed by a doctor for a stable patient"],
)

guide(
    "Urinary burning and frequent urination",
    "Burning while passing urine with frequent urges is most often a urinary tract infection (UTI), which is more common in women and usually needs a doctor's treatment.",
    ["Urinary tract infection", "Not drinking enough water", "Kidney stones (pain in the side or back)", "High blood sugar (frequent urination with thirst)", "Prostate enlargement in older men"],
    ["Is there burning, frequent urges, or blood in the urine?", "Any fever, chills, or pain in the side or back?", "Are you pregnant, diabetic, or have you had UTIs before?", "For men: any difficulty starting or a weak stream?"],
    ["Drink plenty of water", "Do not hold urine for long", "Avoid alcohol and too much caffeine", "Do not take leftover antibiotics; a doctor should decide treatment"],
    ["Burning or frequent urination lasting more than a day", "Blood in the urine", "Symptoms in pregnancy, in men, or in diabetic patients", "Repeated infections"],
    ["Fever with chills and back or side pain (possible kidney infection)", "Unable to pass urine at all with a painful, swollen lower belly", "Confusion in an older person with urinary symptoms"],
    ["General Physician consultation", "Gynaecologist consultation for repeated UTIs or symptoms in pregnancy", "Diabetes Screening Panel if there is frequent urination with excess thirst", "Kidney Function Test (KFT) if a doctor advises", "Catheterization at Home for patients who need a catheter as advised by a doctor"],
)

guide(
    "Skin rash and itching",
    "Rashes and itching are common and usually caused by allergies, irritation, heat or infections. Most are not dangerous, but some rashes need urgent attention.",
    ["Allergic reactions to food, medicines, cosmetics or detergents", "Heat rash and sweating", "Fungal infections in skin folds (ringworm)", "Eczema and dry skin", "Scabies (very itchy, worse at night, affects family members)", "Viral rashes such as chickenpox"],
    ["Where is the rash, how long has it been there, and is it spreading?", "Is it itchy, painful, blistering or peeling?", "Any new medicine, food, soap or cream recently?", "Any fever, or swelling of lips or eyes?", "Do others at home have similar itching?"],
    ["Keep the skin clean and dry; wear loose cotton clothes", "Use a fragrance-free moisturiser for dry skin", "Avoid scratching; keep nails short", "Stop any new product that may have caused it", "Do not apply steroid creams without a doctor's advice, as they can worsen fungal infections"],
    ["A rash that lasts more than a week or keeps returning", "Itching that disturbs sleep", "A spreading ring-shaped rash, or rashes in skin folds", "Painful blisters on one side of the body (possible shingles)", "Rash after starting a new medicine"],
    ["Swelling of the lips, tongue or throat, or difficulty breathing", "A rash that does not fade under a pressed glass, with fever", "Widespread blistering or peeling skin, especially after a new medicine", "Rash with high fever and feeling very unwell"],
    ["Dermatologist consultation", "Paediatrician consultation for rashes in children", "Allergy Screening - Basic for repeated allergic rashes", "General Physician consultation if the rash comes with fever"],
)

guide(
    "Back pain",
    "Most back pain is caused by muscle strain or posture and improves within a few weeks with gentle movement. Bed rest for long periods slows recovery.",
    ["Muscle strain from lifting, sudden movement or poor posture", "Long hours of sitting or desk work", "Slipped disc with pain spreading down the leg (sciatica)", "Arthritis and age-related changes", "Less often: kidney problems, infection or bone weakness"],
    ["How did the pain start, and how long ago?", "Does the pain spread down a leg, with numbness or tingling?", "Any weakness in the legs, or problems controlling urine or stools?", "Any fever, weight loss, or a history of cancer?", "What is your work and daily activity like?"],
    ["Keep gently active; short walks are better than bed rest", "Hot or cold packs for 15 to 20 minutes", "Good posture; take breaks from sitting every 30 to 45 minutes", "Lift with the knees bent, keeping the load close to the body", "Paracetamol as per the pack for pain"],
    ["Pain lasting more than 2 weeks or getting worse", "Pain spreading down the leg below the knee", "Pain that wakes you at night", "Back pain in people over 50, or after a fall"],
    ["New weakness or numbness in both legs", "Loss of control of urine or stools, or numbness around the buttocks", "Back pain with high fever", "Severe pain after a significant injury"],
    ["Orthopaedic consultation", "Orthopaedic Physiotherapy at home", "Vitamin D (25-OH) lab test for persistent aches if a doctor advises"],
)

guide(
    "Knee and joint pain",
    "Joint pain is common, especially with age. Osteoarthritis causes pain with activity, while inflammatory arthritis causes swelling and morning stiffness. Injuries need assessment if the joint is swollen or unstable.",
    ["Osteoarthritis (wear and tear), common after 50", "Injury: sprain, ligament or meniscus tear", "Inflammatory arthritis such as rheumatoid arthritis", "Gout (sudden, very painful swollen joint, often the big toe)", "Viral fevers such as chikungunya can cause long-lasting joint pain"],
    ["Which joints hurt, and is there swelling, redness or warmth?", "Did it start after an injury or gradually?", "Is there stiffness in the morning, and how long does it last?", "Can you walk and bear weight on it?", "Any recent fever?"],
    ["Rest the joint when painful but keep it moving gently", "Ice for a new injury, warmth for chronic stiffness", "Keep a healthy weight to reduce load on knees", "Strengthening exercises, ideally guided by a physiotherapist", "Paracetamol as per the pack for pain"],
    ["Joint pain lasting more than 2 weeks", "Swelling, redness or warmth in a joint", "Morning stiffness lasting more than 30 minutes", "Knee giving way or locking after an injury"],
    ["A hot, red, very painful joint with fever (possible joint infection)", "Unable to bear weight after an injury, or a deformed joint (possible fracture)"],
    ["Orthopaedic consultation", "Orthopaedic Physiotherapy at home", "Sports Injury Physiotherapy for injuries", "Arthritis Panel lab test if a doctor advises", "Vitamin D (25-OH) lab test if a doctor advises"],
)

guide(
    "Sprains and sports injuries",
    "Sprains (ligament injuries) and strains (muscle injuries) are common with sport and falls. Most heal in a few weeks with the right care and rehabilitation.",
    ["Twisting an ankle or knee", "Overuse, sudden sprinting or poor warm-up", "Falls and collisions"],
    ["How did the injury happen, and when?", "Can you put weight on it or move the joint?", "Is there a lot of swelling or bruising, or did you hear a pop?", "Is the area numb, cold or deformed?"],
    ["For the first 48 hours: rest, ice packs wrapped in cloth for 15 to 20 minutes every 2 to 3 hours, a compression bandage and keeping the limb raised", "Avoid heat, alcohol and massage on a fresh injury", "Start gentle movement as pain allows"],
    ["Unable to bear weight or move the joint after 24 to 48 hours", "Severe swelling or bruising", "The joint feels unstable or keeps giving way", "Pain not improving after a week"],
    ["Visible deformity or bone through the skin", "Numb, cold or pale limb below the injury", "Head injury with vomiting, confusion or drowsiness"],
    ["Orthopaedic consultation", "Sports Injury Physiotherapy at home for rehabilitation"],
)

guide(
    "Chest pain",
    "Chest pain must always be taken seriously because it can be a heart attack. Many chest pains are from muscles or acidity, but a heart cause must be ruled out first.",
    ["Heart attack or angina (heart muscle not getting enough blood)", "Acidity and reflux", "Muscle strain or rib injury", "Chest infection or pneumonia", "Anxiety and panic attacks", "Less often: a blood clot in the lung"],
    ["If there is any chance of a heart cause, do not keep asking questions: advise emergency care immediately", "For mild, long-standing pain only: is it linked to meals, movement or pressing on the chest?"],
    ["Do not rely on home remedies for new chest pain", "Rest and avoid exertion until assessed"],
    ["Mild chest discomfort that is clearly linked to meals or movement and comes and goes over days", "Chest pain in someone with diabetes, high BP or high cholesterol, even if mild"],
    ["Chest pain, pressure or tightness, especially spreading to the arm, jaw, neck or back", "Chest pain with sweating, breathlessness, nausea, dizziness or fainting", "Sudden chest pain with breathlessness after long travel or surgery"],
    ["Emergency care first: call 112 or 108", "Cardiologist consultation afterwards for follow-up of heart concerns", "Lipid Profile lab test for heart risk assessment as advised by a doctor"],
)

guide(
    "Breathlessness",
    "Feeling short of breath can come from the lungs, heart, anaemia or anxiety. Sudden or severe breathlessness is an emergency.",
    ["Asthma or COPD", "Chest infection or pneumonia", "Heart failure (worse lying flat, swollen feet)", "Anaemia (low haemoglobin)", "Anxiety and panic", "Being unfit or overweight"],
    ["Did it come on suddenly or slowly over weeks?", "Is it at rest or only on exertion?", "Any cough, wheeze, fever, chest pain or swollen feet?", "Do you have asthma, heart disease or COPD?"],
    ["Sit upright and stay calm; slow breathing helps anxiety-related breathlessness", "Use your prescribed inhaler if you have asthma", "Avoid smoke and dust"],
    ["Breathlessness on exertion that is new or getting worse", "Breathlessness with swollen feet or when lying flat", "Wheezing that keeps coming back"],
    ["Severe breathlessness at rest, unable to speak in sentences", "Blue or grey lips or face", "Breathlessness with chest pain or fainting", "An asthma attack not relieved by the usual inhaler"],
    ["General Physician consultation", "Cardiologist consultation for breathlessness with heart symptoms", "Respiratory Health Panel lab test if a doctor advises"],
)

guide(
    "Dizziness and fainting",
    "Dizziness can mean feeling light-headed, unsteady or that the room is spinning. It is often caused by dehydration, low blood pressure or inner-ear problems.",
    ["Dehydration, skipped meals, heat", "Low blood pressure, especially on standing quickly", "Inner-ear problems causing spinning (vertigo)", "Low blood sugar in diabetic patients", "Anaemia, medicines, heart rhythm problems"],
    ["Is it light-headedness, unsteadiness or a spinning feeling?", "Did you faint or nearly faint?", "Any palpitations, chest pain or breathlessness?", "Are you diabetic, and have you eaten?", "Any new medicines, especially for blood pressure?"],
    ["Sit or lie down at once to avoid a fall", "Drink water and eat something if you have not eaten", "Stand up slowly from lying or sitting", "Diabetic patients should check their sugar if possible"],
    ["Repeated dizziness or fainting", "Dizziness after starting a new medicine", "Spinning dizziness with hearing loss or ringing in the ears", "Dizziness in older adults, who are at risk of falls"],
    ["Fainting with chest pain, palpitations or breathlessness", "Dizziness with face drooping, weakness, slurred speech or double vision", "Fainting during exercise", "A fall with a head injury"],
    ["General Physician consultation", "Cardiologist consultation for fainting with palpitations", "Diabetes Screening Panel or HbA1c lab test if blood sugar problems are suspected"],
)

guide(
    "High blood pressure",
    "High blood pressure (hypertension) usually has no symptoms but raises the risk of heart attack, stroke and kidney disease. A reading of 140/90 mmHg or above on repeated checks is considered high.",
    ["Family history, age", "Excess salt, being overweight, low activity", "Stress, poor sleep, smoking and alcohol", "Kidney disease, thyroid problems, some medicines"],
    ["What were your recent readings, and were they checked more than once at rest?", "Are you already on BP medicines, and are you taking them daily?", "Any headache, chest pain, breathlessness or vision changes?", "Do you have diabetes or kidney disease?"],
    ["Check BP after sitting quietly for 5 minutes, and keep a record", "Reduce salt, pickles and packaged foods", "Walk or exercise for about 30 minutes most days", "Keep a healthy weight, limit alcohol, stop smoking", "Never stop BP medicines without a doctor's advice"],
    ["Readings repeatedly 140/90 or higher", "BP not controlled despite medicines", "Side effects from BP medicines", "A yearly check of kidneys, cholesterol and sugar if you have high BP"],
    ["BP of 180/120 or higher with headache, chest pain, breathlessness, confusion or vision problems", "Signs of stroke: face drooping, arm weakness, speech problems"],
    ["General Physician consultation", "Cardiologist consultation for hard-to-control blood pressure", "Kidney Function Test (KFT) and Lipid Profile lab tests as advised", "Chronic Illness Care for patients needing regular monitoring at home"],
)

guide(
    "Diabetes and high blood sugar",
    "Diabetes means blood sugar stays higher than normal. Type 2 diabetes is very common in India and can be managed well with diet, activity and medicines.",
    ["Family history, being overweight, low physical activity", "Age over 30 to 35 in South Asians", "Diabetes during pregnancy (gestational diabetes)", "Some medicines such as steroids"],
    ["Do you have excess thirst, frequent urination, tiredness, slow-healing wounds or weight loss?", "Have you checked your sugar, and what were the readings?", "Are you already diabetic, and which medicines do you take?", "Any family history of diabetes?"],
    ["Regular meals with less sugar, sweets, refined flour and sugary drinks", "More vegetables, pulses, whole grains and protein", "Walk or exercise for at least 30 minutes most days", "Take diabetes medicines as prescribed and check sugar as advised", "Check the feet daily for cuts or sores"],
    ["Symptoms of high sugar, or a family history and no recent test", "Readings frequently high despite treatment", "A foot wound that is not healing", "Regular checks of kidneys, eyes, cholesterol and HbA1c every 3 to 6 months for diabetic patients"],
    ["Low sugar symptoms not improving after taking sugar: confusion, sweating, shaking, fainting", "Very high sugar with vomiting, fast breathing, drowsiness or confusion", "A foot that is black, swollen or hot with fever"],
    ["General Physician consultation", "Diabetes Screening Panel and HbA1c lab tests", "Kidney Function Test (KFT) and Lipid Profile lab tests for diabetic patients", "Wound Dressing at Home for diabetic foot wounds", "Injection At Home for insulin support when prescribed", "Chronic Illness Care for long-term support"],
)

guide(
    "Tiredness and fatigue",
    "Feeling tired all the time is common and often linked to sleep, stress or diet. Persistent tiredness can be caused by anaemia, thyroid problems, vitamin deficiencies or diabetes.",
    ["Poor sleep, stress, overwork", "Anaemia (low haemoglobin), especially in women", "Underactive thyroid", "Low vitamin B12 or vitamin D", "Diabetes, recent viral illness, depression"],
    ["How long have you felt tired, and is it getting worse?", "How is your sleep, mood and appetite?", "Any weight change, hair fall, feeling cold, or breathlessness?", "For women: are your periods heavy?", "Are you vegetarian, or on long-term medicines?"],
    ["Keep a regular sleep routine of 7 to 8 hours", "Eat balanced meals with iron-rich foods (greens, pulses, jaggery in moderation)", "Spend some time in sunlight and stay active", "Limit screens late at night"],
    ["Tiredness lasting more than 2 to 3 weeks without a clear reason", "Tiredness with weight loss, breathlessness or heavy periods", "Low mood or loss of interest in things"],
    ["Tiredness with chest pain, fainting or severe breathlessness", "Thoughts of self-harm: contact Tele-MANAS 14416 or call 112"],
    ["General Physician consultation", "Thyroid Profile - Total, Vitamin B12 and Vitamin D (25-OH) lab tests as advised", "Full Body Checkup - Essential for a broad assessment"],
)

guide(
    "Thyroid problems",
    "The thyroid gland controls metabolism. An underactive thyroid (hypothyroidism) is common, especially in women, and is easily tested and treated.",
    ["Underactive thyroid: tiredness, weight gain, feeling cold, constipation, dry skin, hair fall, heavy or irregular periods", "Overactive thyroid: weight loss, palpitations, sweating, anxiety, tremor, loose motions"],
    ["Which of these symptoms do you have, and for how long?", "Are you already on thyroid medicine, and when was your last test?", "Are you pregnant or planning pregnancy?"],
    ["Take thyroid medicine on an empty stomach at the same time each day, as prescribed", "Do not stop or change the dose without a doctor"],
    ["Symptoms suggesting a thyroid problem", "A swelling in the front of the neck", "Thyroid tests every 6 to 12 months if on treatment, or as advised", "Planning pregnancy or pregnant with a thyroid condition"],
    ["Very fast heartbeat with fever, confusion or agitation", "Severe drowsiness and confusion in someone with known hypothyroidism"],
    ["General Physician consultation", "Thyroid Profile - Total (T3, T4, TSH) lab test", "Gynaecologist consultation for thyroid concerns in pregnancy or with irregular periods"],
)

guide(
    "Allergies",
    "Allergies happen when the immune system reacts to harmless triggers such as dust, pollen, foods or medicines. Most cause sneezing, itching or rashes; a few cause dangerous reactions.",
    ["Dust mites, pollen, pet dander, mould", "Foods such as nuts, shellfish, eggs and milk", "Medicines such as some antibiotics and painkillers", "Insect stings"],
    ["What symptoms do you get: sneezing, runny nose, itchy eyes, hives, wheezing?", "Do you notice a trigger such as dust, season, food or a medicine?", "Have you ever had swelling of the lips or difficulty breathing?"],
    ["Avoid known triggers; keep rooms dust-free and wash bedding weekly", "Saline nasal rinses can help a runny nose", "Note the food or medicine that caused a reaction and tell every doctor"],
    ["Frequent sneezing, blocked nose or itchy eyes affecting daily life", "Repeated hives", "Wheezing with allergies"],
    ["Swelling of the lips, tongue or throat", "Difficulty breathing or swallowing", "Dizziness or fainting after a food, sting or medicine (anaphylaxis)"],
    ["General Physician consultation", "Dermatologist consultation for skin allergies", "Allergy Screening - Basic lab test"],
)

guide(
    "Period problems",
    "Many women have period pain or irregular cycles. Severe pain, very heavy bleeding or missed periods need a doctor's assessment.",
    ["Period pain (dysmenorrhoea)", "Hormonal changes, stress, weight change", "PCOS (irregular periods, acne, excess hair, weight gain)", "Thyroid problems", "Fibroids or endometriosis", "Pregnancy (missed period)"],
    ["How long is your cycle, and when was your last period?", "Is the bleeding heavy (changing pads every 1 to 2 hours) or with large clots?", "Is the pain severe enough to miss work or school?", "Could you be pregnant?"],
    ["A warm compress on the lower belly and gentle exercise", "Paracetamol as per the pack for pain", "Track periods in a calendar or app", "Iron-rich foods if bleeding is heavy"],
    ["Periods that are very painful, very heavy or last more than 7 days", "Missed periods (after ruling out pregnancy) or cycles shorter than 21 or longer than 35 days", "Bleeding between periods or after sex", "Any bleeding after menopause"],
    ["Very heavy bleeding with dizziness or fainting", "Severe lower abdominal pain with a missed period (possible ectopic pregnancy)"],
    ["Gynaecologist consultation", "Thyroid Profile - Total lab test if a doctor advises", "Women's Health Checkup"],
)

guide(
    "Pregnancy concerns",
    "Pregnancy brings many normal changes, but some symptoms need prompt care. Pregnant women should always be advised to speak to a doctor before taking any medicine.",
    ["Nausea and vomiting in early pregnancy", "Back pain, tiredness, heartburn and frequent urination", "Infections, high blood pressure and diabetes in pregnancy"],
    ["How many weeks pregnant are you?", "What symptom are you worried about, and since when?", "Any bleeding, pain, fever, swelling or headache?", "Is the baby moving normally (after about 24 weeks)?"],
    ["Small frequent meals for nausea; plenty of fluids", "Rest, and avoid heavy lifting", "Take only medicines approved by your doctor", "Keep all antenatal check-ups"],
    ["Vomiting that stops you keeping fluids down", "Fever, burning urine or unusual discharge", "Swelling of the face and hands", "Any new or worrying symptom"],
    ["Vaginal bleeding or fluid leakage", "Severe abdominal pain", "Severe headache, blurred vision or fits", "The baby moving much less than usual"],
    ["Gynaecologist consultation", "Injection At Home or IVF Injection at Home for injections prescribed by the treating doctor"],
)

guide(
    "Elderly care and falls",
    "Older adults are more likely to have several long-term conditions, take many medicines and fall. Small changes such as new confusion can signal an illness.",
    ["Weak muscles, poor balance, low vision", "Medicines that cause dizziness or low BP", "Infections such as UTI or chest infection causing sudden confusion", "Dementia and memory loss", "Living alone without support"],
    ["What has changed recently: confusion, eating, walking, sleep, falls?", "Which medicines are they taking, and who manages them?", "Is there someone with them during the day?", "Are they able to bathe, eat and walk on their own?"],
    ["Remove trip hazards, add grab bars and good lighting", "Keep a written medicine list and use a pill box", "Encourage regular meals, fluids and gentle exercise", "Arrange regular check-ups"],
    ["Repeated falls or fear of falling", "Sudden confusion, sleepiness or behaviour change", "Weight loss or not eating", "Difficulty managing medicines"],
    ["A fall with head injury, inability to get up, or suspected fracture", "Sudden confusion with fever, or stroke signs"],
    ["General Physician consultation", "Elderly Care for ongoing nursing support at home", "Elderly Caretaker or Patient Attendant for daily help", "Dementia Care for memory loss", "Neuro Physiotherapy or Orthopaedic Physiotherapy for balance and strength", "Senior Citizen Health Checkup"],
)

guide(
    "Bedridden patient care and bedsores",
    "Patients who stay in bed are at risk of bedsores (pressure ulcers), chest infections, constipation, stiff joints and blood clots. Good nursing care prevents most of these problems.",
    ["Pressure on the same area for long periods (back of the head, shoulders, lower back, hips, heels)", "Moisture from sweat or incontinence", "Poor nutrition and dehydration"],
    ["How long has the patient been bedridden, and why?", "Are there any red or broken areas on the skin?", "Can the patient move or turn by themselves?", "Is there a catheter or feeding tube?", "Who is caring for the patient day and night?"],
    ["Change the patient's position at least every 2 hours", "Keep skin clean and dry; check pressure areas daily", "Use an air or foam mattress if possible", "Give enough fluids and protein-rich food", "Gentle range-of-motion exercises for joints"],
    ["A red area that does not fade or any broken skin", "A wound that is getting bigger, smelly or discharging", "Constipation for more than 3 days", "Reduced eating or drinking"],
    ["Fever with a wound or a catheter", "Breathlessness, chest pain or a swollen, painful leg", "Drowsiness or confusion"],
    ["Bedridden Patient Care", "Wound Dressing at Home for bedsores and wounds", "Catheterization at Home for catheter care", "Patient Attendant for daily support", "Palliative Care for serious illness"],
)

guide(
    "Recovery after surgery",
    "After surgery, careful wound care, pain control, safe movement and rehabilitation speed recovery and prevent complications.",
    ["Normal post-operative pain and swelling", "Wound infection", "Stiffness and weakness after joint or bone surgery", "Blood clots from not moving"],
    ["What surgery was done, and when?", "How does the wound look: red, swollen, oozing or smelly?", "Any fever, increasing pain or calf swelling?", "Has the surgeon advised physiotherapy or dressings?"],
    ["Follow the surgeon's instructions for wound care and medicines", "Keep the wound clean and dry until told otherwise", "Start walking and exercises as advised", "Eat protein-rich food and drink enough water"],
    ["Increasing redness, swelling, discharge or smell from the wound", "Fever after surgery", "Pain getting worse instead of better", "Not able to do the exercises advised"],
    ["The wound opening up or bleeding heavily", "Breathlessness or chest pain", "A painful, swollen calf", "High fever with feeling very unwell"],
    ["Wound Dressing at Home", "Post-Surgery Physiotherapy at home", "Injection At Home or IV Therapy at Home for prescribed medicines", "Patient Attendant for support during recovery", "Orthopaedic consultation after bone or joint surgery"],
)

guide(
    "Stroke recovery and neurological conditions",
    "After a stroke or with conditions such as Parkinson's disease, regular physiotherapy and nursing support help regain movement, independence and safety.",
    ["Weakness on one side after a stroke", "Stiffness, tremor and slow movement in Parkinson's disease", "Balance problems and falls", "Swallowing and speech difficulties"],
    ["What is the condition, and how long ago did it start?", "What can the patient do on their own: sit, stand, walk, eat?", "Any new weakness or speech change recently?", "Who helps the patient at home?"],
    ["Follow the prescribed medicines and exercises daily", "Make the home safe to prevent falls", "Give soft food and upright positioning if swallowing is hard"],
    ["Slow progress or new difficulties", "Frequent falls", "Choking or coughing while eating"],
    ["Any new stroke signs: face drooping, arm weakness, speech difficulty - call 112 immediately", "Seizures or sudden severe headache"],
    ["Neuro Physiotherapy at home", "Chronic Illness Care", "Patient Attendant or Elderly Caretaker for daily support", "General Physician consultation for medical follow-up"],
)

guide(
    "Hair fall and acne",
    "Hair fall and acne are very common and usually manageable. Sudden or patchy hair loss and severe acne need a dermatologist.",
    ["Hair fall: stress, recent illness or fever, poor diet, thyroid problems, low iron or vitamin levels, hormonal changes", "Acne: hormones, oily skin, some cosmetics, PCOS in women"],
    ["How long has it been happening, and is it gradual or sudden?", "Is hair loss patchy or general?", "Any recent illness, stress or weight change?", "For women: are periods regular?"],
    ["Balanced diet with enough protein", "Gentle hair care; avoid tight hairstyles and harsh treatments", "For acne: wash the face twice daily with a mild cleanser and avoid picking spots"],
    ["Sudden or patchy hair loss", "Acne leaving scars or not improving after 2 to 3 months", "Hair fall with tiredness, weight change or irregular periods"],
    ["Not usually urgent"],
    ["Dermatologist consultation", "Thyroid Profile - Total, Vitamin B12 and Vitamin D (25-OH) lab tests if a doctor advises", "Gynaecologist consultation if acne or hair changes come with irregular periods"],
)

# ─────────────────────────────────────────────────────────────────────────────
# Matching table
# ─────────────────────────────────────────────────────────────────────────────
story.append(PageBreak())
p("Choosing the right Docnity service", "h1")
p("<b>Service matching - how to choose.</b> When the patient's concern is clear and there are no emergency signs, suggest one main service and at most two supporting ones. If unsure, the General Physician is the safest first choice for adults and the Paediatrician for children.")
table([
    ["Patient's concern", "First suggestion", "Also useful"],
    ["Fever, cough, cold, sore throat (adult)", "General Physician", "Fever Panel - Basic (fever 3+ days)"],
    ["Fever or illness in a child", "Paediatrician", "Child Health Checkup (later)"],
    ["Skin rash, itching, acne, hair fall", "Dermatologist", "Allergy Screening - Basic"],
    ["Back, knee, joint pain; sprains", "Orthopaedic", "Orthopaedic / Sports Injury Physiotherapy"],
    ["Periods, pregnancy, women's health", "Gynaecologist", "Women's Health Checkup"],
    ["High BP, palpitations, heart follow-up", "Cardiologist", "Lipid Profile, Kidney Function Test"],
    ["Diabetes or high sugar", "General Physician", "HbA1c, Diabetes Screening Panel"],
    ["Tiredness, weight change, hair fall", "General Physician", "Thyroid Profile, Vitamin B12, Vitamin D"],
    ["Prescribed injection or IV drip", "Injection At Home / IV Therapy at Home", "-"],
    ["Wound, surgical dressing, bedsore", "Wound Dressing at Home", "Bedridden Patient Care"],
    ["Urinary catheter needs", "Catheterization at Home", "-"],
    ["Vaccines", "Vaccination at Home", "Paediatrician"],
    ["Elderly parent needs daily support", "Elderly Care / Elderly Caretaker", "Senior Citizen Health Checkup"],
    ["Memory loss or dementia", "Dementia Care", "General Physician"],
    ["Bedridden patient", "Bedridden Patient Care", "Wound Dressing at Home, Patient Attendant"],
    ["Serious or terminal illness, comfort care", "Palliative Care", "Patient Attendant"],
    ["Recovery after surgery", "Post-Surgery Physiotherapy", "Wound Dressing at Home"],
    ["Stroke or Parkinson's recovery", "Neuro Physiotherapy", "Chronic Illness Care"],
    ["Routine health check", "Full Body Checkup - Essential or Advanced", "Men's / Women's / Senior Citizen Health Checkup"],
], [62 * mm, 55 * mm, 53 * mm])

# ─────────────────────────────────────────────────────────────────────────────
# App FAQ
# ─────────────────────────────────────────────────────────────────────────────
p("Using the Docnity app", "h1")
faq = [
    ("How do I book a service on Docnity?", "Open Services and choose the care you need, select a specific service or professional, enter the patient and visit details, choose an address and an available time, then review the price and confirm with an available payment option. The booking then appears in Bookings."),
    ("How do I book a doctor consultation?", "Open Services, then Doctor Consultation. Choose a symptom or speciality, select an available doctor and slot, review the details and confirm."),
    ("How do I book home nursing, physiotherapy or a caretaker?", "Open Services and choose Nursing Care, Physiotherapy or Caretaker. Pick the specific service or plan, enter the patient and address details, choose an available time, then review and confirm."),
    ("How do I book a lab test at home?", "Open Services, then Lab Tests. Choose the test, complete the booking details and choose an available sample collection slot, then review and confirm. Check whether the test needs fasting."),
    ("How do I see or cancel my bookings?", "Open Bookings to see upcoming and past appointments. Tap a booking for its status and actions. If cancellation is still allowed for that booking, use Cancel in its details and follow the confirmation; availability depends on the booking status and policy shown in the app."),
    ("How do I reschedule a visit?", "Open Bookings and select the visit. If Reschedule is offered for that booking, choose a new available time and confirm."),
    ("How do I track my provider?", "Open an active booking in Bookings. Live tracking appears there once a provider is assigned and tracking is available for that visit."),
    ("Where are my lab reports, invoices and prescriptions?", "Open the relevant booking in Bookings. Lab reports appear as View / Download Report once released by the lab. Invoices are under View Invoice on completed bookings. Prescriptions or visit summaries appear when the provider has added them."),
    ("How do I report a problem with a booking?", "Open the booking in Bookings and tap Report an issue so the support request is linked to the right visit."),
    ("Are Docnity home visits suitable for emergencies?", "No. For emergencies call 112 or 108, or go to the nearest hospital emergency department. Docnity home services are for non-emergency care."),
]
for q, a in faq:
    story.append(KeepTogether([Paragraph(f"<b>Docnity app - {q}</b>", S["body"]), Paragraph(a, S["body"])]))

story.append(Spacer(1, 10))
p("<i>This knowledge base provides general health information for the Docnity AI assistant. It is not a diagnosis and does not replace a consultation with a qualified doctor. In an emergency call 112 or 108.</i>", "sub")


def footer(canvas, doc):
    canvas.saveState()
    canvas.setFont("Helvetica", 8)
    canvas.setFillColor(MUTED)
    canvas.drawString(18 * mm, 10 * mm, "Docnity Health Knowledge Base - general guidance, not a diagnosis. Emergencies: call 112 or 108.")
    canvas.drawRightString(A4[0] - 18 * mm, 10 * mm, f"Page {doc.page}")
    canvas.restoreState()


doc = SimpleDocTemplate(
    str(OUT), pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm, topMargin=16 * mm, bottomMargin=18 * mm,
    title="Docnity Health Knowledge Base", author="Docnity", subject="Symptom guidance and service matching for Docnity AI",
)
doc.build(story, onFirstPage=footer, onLaterPages=footer)
print(f"Wrote {OUT} ({OUT.stat().st_size // 1024} KB)")
