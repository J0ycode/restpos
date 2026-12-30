import { useEffect, useState } from 'react';
import '@fontsource-variable/bodoni-moda/opsz.css';
import '@fontsource-variable/instrument-sans/wght.css';
import '../../guest.css';

const en = {
  table: 'Table', order: 'Order', loading: 'Loading…', retry: 'Try again', close: 'Close', optional: 'optional',
  search: 'Search the menu', veg: 'Veg only', diets: { veg: 'Vegetarian', nonveg: 'Non-vegetarian', egg: 'Contains egg' }, noMenu: 'The menu is not online yet.', noMatch: 'No dish matches your search.', add: 'Add', soldOut: 'Sold out',
  pickup: 'Pickup', delivery: 'Delivery', viewOrder: 'View order', yourOrder: 'Your order', size: 'Size', choose: 'choose', chooseFirst: 'Choose the required options', kitchenNote: 'Note for the kitchen',
  less: 'One less', more: 'One more', service: 'Service charge (optional)', packing: 'Packing and delivery', tax: 'Tax', total: 'Total', name: 'Name', phone: 'Phone', phonePoints: 'Phone (optional, to earn points)', address: 'Delivery address',
  updates: 'Send me updates about this order on WhatsApp.', payOnline: 'Pay online', payOnlineHow: 'Pay by UPI, card, wallet or net banking. This page updates by itself after you pay.',
  offers: 'Send me offers on WhatsApp. I can stop them at any time.', place: 'Place order', payTable: 'Pay at the table when you are done.', payCollect: 'Pay when you collect your order.', payReceive: 'Pay when you receive your order.',
  callStaff: 'Call staff', askBill: 'Ask for the bill', called: 'Request sent. Someone will come to your table.',
  received: 'Order received', noCharge: 'Nothing to pay', accepted: 'Accepted by the restaurant', foodReady: 'Food is ready', onWay: 'On the way', paid: 'Paid', collected: 'Collected', delivered: 'Delivered', cancelled: 'This order was cancelled',
  charges: 'Tax and charges', discount: 'Discount', invoice: 'Invoice', payUpi: 'Pay by UPI', payOpen: 'Open a UPI app', payScan: 'Or scan this code from another phone.', payConfirm: 'This page cannot see your payment. Show it to the staff, who will confirm it and close the bill.',
  how: 'How was it?', outOf5: 'out of 5', comment: 'Comment', sendReview: 'Send review', thanks: 'Thank you for your review.', orderMore: 'Order more', waiting: 'Waiting for the restaurant to accept', refused: 'The restaurant could not accept this', offline: 'No connection. What you see here may be out of date.', needPhone: 'Add your phone number as well, or clear your name and the offers box.',
  joinTitle: 'Join the waitlist', joinClosed: 'The waitlist is closed right now. Please ask the staff.', groups: 'Groups waiting now', guests: 'Number of guests', join: 'Join the waitlist',
  yourPlace: 'Your place in the queue', placeNote: 'Keep this page open. It updates by itself.', seated: 'Your table is ready. Please see the staff.', placeClosed: 'You are no longer on the waitlist.', leave: 'Leave the waitlist', leaveSure: 'Leave the waitlist? You will lose your place.', joinAgain: 'Join again',
  stopTitle: 'Stop offers', stopAsk: 'Stop offers and promotions from', stopped: 'Done. You will not get offers from', language: 'Language',
  hungry: 'Hungry?', orderEat: 'Order and eat', categories: 'Categories', all: 'All', popular: 'Popular now', menu: 'Our menu', from: 'from', save: 'Save', saved: 'Saved', noSaved: 'Tap the heart on a dish to save it here.', sort: 'Sort', sortMenu: 'Menu order', sortLow: 'Price: low to high', sortHigh: 'Price: high to low',
  before: 'Previous', after: 'Next', countOf: (n, all) => `${n} of ${all}`, locale: 'en-IN', stop: '.', lunch: 'Lunch', dinner: 'Dinner', call: 'Call',
  seePlans: 'See meal plans', plans: 'Meal plans', plansGone: 'No plans here', plansGoneNote: 'This link is wrong, or the restaurant does not take orders online right now.', noPlans: 'No plans right now', noPlansNote: 'The restaurant has no meal plans on sale. Call to ask when they return.',
  weekly: 'Weekly plan', monthly: 'Monthly plan', everyDay: 'every day', dayRange: (a, b) => `${a} to ${b}`, and: 'and', mealCount: (n) => `${n} ${n === 1 ? 'meal' : 'meals'}`,
  onePortion: 'for one portion', plusTax: 'plus tax', withTax: 'tax included', choosePlan: 'Choose this plan', onPlate: 'On the plate', weekMenu: 'The week’s menu', menuLater: 'Menu not set yet', menuNote: 'The restaurant can change a dish. You see each day’s food before you eat it.',
  portions: 'Portions', startOn: 'Start on', closedStart: (day, time) => `From ${day}. The restaurant needs your request by ${time} the day before.`, howGet: 'How do you want your meals?', sendRequest: 'Send request', payLater: 'You pay the restaurant when it accepts. Nothing is charged now.', phoneHint: 'The restaurant calls this number about your plan.',
  myPlan: 'My meal plan', linkGone: 'This link does not work', linkGoneNote: 'Check that you copied all of it, or ask the restaurant for a new one.',
  today: 'Today', tomorrow: 'Tomorrow', comingDays: 'Coming meals', noneTomorrow: 'No meal tomorrow. This is your next one.', noDays: 'No meals in the next two weeks', noDaysNote: 'Your meals show here two weeks ahead.',
  waitTitle: 'Waiting for the restaurant', waitNote: 'It will accept your request and take the payment. Nothing is cooked or charged before that.', waitDay: 'You can change meals once the restaurant accepts.',
  rejectedTitle: 'The restaurant could not accept this plan', rejectedNote: 'Nothing was charged. Call the restaurant to ask why, or choose another plan.', finishedTitle: 'All your meals are served', finishedNote: 'This plan is finished. Start a new one to keep eating with us.', endedTitle: 'This plan has ended', endedNote: 'No more meals are coming. Call the restaurant if this is a surprise.',
  cancelMeal: 'Cancel meal', undo: 'Undo', askMore: 'Request more', skippedNote: 'Cancelled. This meal moves to the end of your plan.', mealCancelled: 'Cancelled', stoppedNote: 'Cancelled by the restaurant. This meal moves to the end of your plan.', notMade: 'Not made', notMadeNote: 'Not made. It stays in your plan.', madeNote: 'The restaurant has started this meal.', noMenuNote: 'The restaurant has not chosen this day’s food yet.',
  openUntil: (time, day) => `You can change this meal until ${time}, ${day}.`, closedNote: (time) => `Too late to change this meal. Changes close at ${time} the day before.`, cancelUntil: (time) => `Cancel before ${time}.`,
  mealsLeft: 'Meals left', ofAll: (n) => `of ${n}`, startsOn: 'Starts', endsOn: 'Last meal', getBy: 'You get it by',
  yourExtras: 'What you asked for', extraFor: 'For', extraStatus: { requested: 'Waiting for the restaurant', accepted: 'Accepted', rejected: 'Not possible', expired: 'Could not be made' }, takeBack: 'Take back', dropsExtras: 'Cancelling this meal also cancels what you asked for with it.', alsoCancelled: (list) => `Also cancelled: ${list}.`, undoNoExtras: 'Undo brings back the meal only.', dishGone: 'That dish is no longer on offer. Choose another one.', extraNote: 'The restaurant says yes or no. You pay for it separately.', chooseDish: 'Choose a dish', soldToday: 'Sold out today', noExtras: 'Nothing can be added right now.',
  pause: 'Pause dates', pauseNote: 'Going away? Cancel every meal between two dates at once.', pauseFrom: 'First day', pauseTo: 'Last day', pauseDo: 'Pause these dates', pauseDone: (n) => (n === 1 ? '1 meal cancelled' : `${n} meals cancelled`), pauseNone: 'No meals to cancel on these dates.', pauseLate: 'Too late to cancel', pauseDropsExtras: 'What you asked for with these meals is cancelled too.', pauseBack: 'Cancelled meals move to the end of your plan. To bring one back, open its day and press Undo.', done: 'Done',
  notify: 'Know tomorrow’s food', notifyNote: 'Get a notification each evening, before changes close.', notifyOn: 'Turn on notifications', notifyOff: 'Turn off', notifyIsOn: 'Notifications are on for this phone or computer.', notifyBlocked: 'Notifications are blocked. Allow them for this site in your browser’s settings, then open this page again.', notifyFail: 'Notifications could not be changed. Please try again.',
  iosNote: 'To get notifications on an iPhone or iPad, put this page on your Home Screen:', iosSteps: ['Tap the Share button in the browser.', 'Choose “Add to Home Screen”.', 'Open the plan from the new icon and turn on notifications.'],
};
const hi = {
  table: 'टेबल', order: 'ऑर्डर', loading: 'लोड हो रहा है…', retry: 'फिर कोशिश करें', close: 'बंद करें', optional: 'वैकल्पिक',
  search: 'मेन्यू में खोजें', veg: 'केवल शाकाहारी', diets: { veg: 'शाकाहारी', nonveg: 'मांसाहारी', egg: 'अंडा है' }, noMenu: 'मेन्यू अभी ऑनलाइन नहीं है।', noMatch: 'आपकी खोज से कोई व्यंजन नहीं मिला।', add: 'जोड़ें', soldOut: 'खत्म हो गया',
  pickup: 'पिकअप', delivery: 'डिलीवरी', viewOrder: 'ऑर्डर देखें', yourOrder: 'आपका ऑर्डर', size: 'साइज़', choose: 'चुनें', chooseFirst: 'ज़रूरी विकल्प चुनें', kitchenNote: 'रसोई के लिए नोट',
  less: 'एक कम करें', more: 'एक और जोड़ें', service: 'सर्विस चार्ज (वैकल्पिक)', packing: 'पैकिंग और डिलीवरी', tax: 'टैक्स', total: 'कुल', name: 'नाम', phone: 'फ़ोन', phonePoints: 'फ़ोन (वैकल्पिक, पॉइंट पाने के लिए)', address: 'डिलीवरी का पता',
  updates: 'इस ऑर्डर की जानकारी मुझे WhatsApp पर भेजें।', payOnline: 'ऑनलाइन भुगतान करें', payOnlineHow: 'UPI, कार्ड, वॉलेट या नेट बैंकिंग से भुगतान करें। भुगतान के बाद यह पेज अपने आप बदल जाएगा।',
  offers: 'मुझे WhatsApp पर ऑफ़र भेजें। मैं इन्हें कभी भी बंद कर सकता/सकती हूँ।', place: 'ऑर्डर करें', payTable: 'खाने के बाद टेबल पर भुगतान करें।', payCollect: 'ऑर्डर लेते समय भुगतान करें।', payReceive: 'ऑर्डर मिलने पर भुगतान करें।',
  callStaff: 'स्टाफ़ को बुलाएँ', askBill: 'बिल मँगाएँ', called: 'अनुरोध भेज दिया गया। कोई आपकी टेबल पर आएगा।',
  received: 'ऑर्डर मिल गया', noCharge: 'कोई भुगतान नहीं करना है', accepted: 'रेस्टोरेंट ने स्वीकार किया', foodReady: 'खाना तैयार है', onWay: 'रास्ते में है', paid: 'भुगतान हो गया', collected: 'ले लिया गया', delivered: 'पहुँचा दिया गया', cancelled: 'यह ऑर्डर रद्द कर दिया गया',
  charges: 'टैक्स और शुल्क', discount: 'छूट', invoice: 'इनवॉइस', payUpi: 'UPI से भुगतान करें', payOpen: 'UPI ऐप खोलें', payScan: 'या दूसरे फ़ोन से यह कोड स्कैन करें।', payConfirm: 'यह पेज आपका भुगतान नहीं देख सकता। स्टाफ़ को भुगतान दिखाएँ, वे पुष्टि करके बिल बंद करेंगे।',
  how: 'आपको कैसा लगा?', outOf5: '5 में से', comment: 'टिप्पणी', sendReview: 'राय भेजें', thanks: 'आपकी राय के लिए धन्यवाद।', orderMore: 'और ऑर्डर करें', waiting: 'रेस्टोरेंट की स्वीकृति का इंतज़ार है', refused: 'रेस्टोरेंट इसे स्वीकार नहीं कर सका', offline: 'कनेक्शन नहीं है। यहाँ दिख रही जानकारी पुरानी हो सकती है।', needPhone: 'अपना फ़ोन नंबर भी भरें, या नाम और ऑफ़र का चुनाव हटा दें।',
  joinTitle: 'वेटलिस्ट में शामिल हों', joinClosed: 'वेटलिस्ट अभी बंद है। कृपया स्टाफ़ से पूछें।', groups: 'अभी इंतज़ार कर रहे समूह', guests: 'मेहमानों की संख्या', join: 'वेटलिस्ट में शामिल हों',
  yourPlace: 'कतार में आपका स्थान', placeNote: 'यह पेज खुला रखें। यह अपने आप अपडेट होता है।', seated: 'आपकी टेबल तैयार है। कृपया स्टाफ़ से मिलें।', placeClosed: 'आप अब वेटलिस्ट में नहीं हैं।', leave: 'वेटलिस्ट छोड़ें', leaveSure: 'वेटलिस्ट छोड़ें? आपका स्थान चला जाएगा।', joinAgain: 'फिर शामिल हों',
  stopTitle: 'ऑफ़र बंद करें', stopAsk: 'इनके ऑफ़र और प्रचार बंद करें:', stopped: 'हो गया। अब इनके ऑफ़र नहीं आएँगे:', language: 'भाषा',
  hungry: 'भूख लगी है?', orderEat: 'ऑर्डर करें और खाएँ', categories: 'श्रेणियाँ', all: 'सभी', popular: 'अभी लोकप्रिय', menu: 'हमारा मेन्यू', from: 'से शुरू', save: 'सहेजें', saved: 'सहेजे गए', noSaved: 'व्यंजन यहाँ सहेजने के लिए उसके दिल पर टैप करें।', sort: 'क्रम', sortMenu: 'मेन्यू का क्रम', sortLow: 'कीमत: कम से ज़्यादा', sortHigh: 'कीमत: ज़्यादा से कम',
  before: 'पिछला', after: 'अगला', countOf: (n, all) => `${all} में से ${n}`, locale: 'hi-IN', stop: '।', lunch: 'दोपहर का खाना', dinner: 'रात का खाना', call: 'फ़ोन करें',
  seePlans: 'मील प्लान देखें', plans: 'मील प्लान', plansGone: 'यहाँ कोई प्लान नहीं है', plansGoneNote: 'यह लिंक गलत है, या रेस्टोरेंट अभी ऑनलाइन ऑर्डर नहीं ले रहा है।', noPlans: 'अभी कोई प्लान नहीं है', noPlansNote: 'रेस्टोरेंट का कोई मील प्लान अभी उपलब्ध नहीं है। दोबारा कब मिलेगा, यह फ़ोन करके पूछें।',
  weekly: 'साप्ताहिक प्लान', monthly: 'मासिक प्लान', everyDay: 'हर दिन', dayRange: (a, b) => `${a} से ${b}`, and: 'और', mealCount: (n) => `${n} बार का खाना`,
  onePortion: 'एक व्यक्ति के लिए', plusTax: 'टैक्स अलग से', withTax: 'टैक्स शामिल', choosePlan: 'यह प्लान चुनें', onPlate: 'थाली में', weekMenu: 'हफ़्ते का मेन्यू', menuLater: 'मेन्यू अभी तय नहीं है', menuNote: 'रेस्टोरेंट व्यंजन बदल सकता है। हर दिन का खाना आपको पहले से दिखेगा।',
  portions: 'कितने लोगों के लिए', startOn: 'शुरू करने की तारीख', closedStart: (day, time) => `${day} से। अनुरोध एक दिन पहले ${time} तक भेजें।`, howGet: 'खाना कैसे लेंगे?', sendRequest: 'अनुरोध भेजें', payLater: 'रेस्टोरेंट के स्वीकार करने पर भुगतान करें। अभी कोई पैसा नहीं लगेगा।', phoneHint: 'प्लान के बारे में रेस्टोरेंट इसी नंबर पर फ़ोन करेगा।',
  myPlan: 'मेरा मील प्लान', linkGone: 'यह लिंक काम नहीं कर रहा', linkGoneNote: 'देखें कि पूरा लिंक कॉपी हुआ है, या रेस्टोरेंट से नया लिंक माँगें।',
  today: 'आज', tomorrow: 'कल', comingDays: 'आने वाला खाना', noneTomorrow: 'कल का खाना नहीं है। यह आपका अगला खाना है।', noDays: 'अगले दो हफ़्तों में कोई खाना नहीं है', noDaysNote: 'यहाँ दो हफ़्ते आगे तक का खाना दिखता है।',
  waitTitle: 'रेस्टोरेंट के जवाब का इंतज़ार है', waitNote: 'रेस्टोरेंट आपका अनुरोध स्वीकार करके भुगतान लेगा। उससे पहले न खाना बनेगा, न पैसा लगेगा।', waitDay: 'रेस्टोरेंट के स्वीकार करने के बाद आप खाना बदल सकेंगे।',
  rejectedTitle: 'रेस्टोरेंट यह प्लान स्वीकार नहीं कर सका', rejectedNote: 'कोई पैसा नहीं लिया गया। कारण जानने के लिए रेस्टोरेंट को फ़ोन करें, या दूसरा प्लान चुनें।', finishedTitle: 'आपका पूरा खाना परोसा जा चुका है', finishedNote: 'यह प्लान पूरा हो गया है। आगे भी खाना पाने के लिए नया प्लान लें।', endedTitle: 'यह प्लान बंद हो गया है', endedNote: 'अब और खाना नहीं आएगा। कोई सवाल हो तो रेस्टोरेंट को फ़ोन करें।',
  cancelMeal: 'खाना रद्द करें', undo: 'वापस लाएँ', askMore: 'और मँगाएँ', skippedNote: 'रद्द हो गया। यह खाना आपके प्लान के अंत में जुड़ जाएगा।', mealCancelled: 'रद्द', stoppedNote: 'रेस्टोरेंट ने रद्द किया। यह खाना आपके प्लान के अंत में जुड़ जाएगा।', notMade: 'नहीं बना', notMadeNote: 'यह खाना नहीं बना। यह आपके प्लान में बाकी है।', madeNote: 'रेस्टोरेंट ने यह खाना बनाना शुरू कर दिया है।', noMenuNote: 'रेस्टोरेंट ने इस दिन का खाना अभी तय नहीं किया है।',
  openUntil: (time, day) => `आप ${day} ${time} तक इसे बदल सकते हैं।`, closedNote: (time) => `अब यह खाना बदला नहीं जा सकता। बदलाव एक दिन पहले ${time} तक ही होते हैं।`, cancelUntil: (time) => `${time} से पहले रद्द करें।`,
  mealsLeft: 'बाकी खाना', ofAll: (n) => `कुल ${n} में से`, startsOn: 'शुरुआत', endsOn: 'आखिरी खाना', getBy: 'खाना कैसे मिलेगा',
  yourExtras: 'आपने और क्या मँगाया', extraFor: 'इसके साथ', extraStatus: { requested: 'रेस्टोरेंट के जवाब का इंतज़ार', accepted: 'स्वीकार हुआ', rejected: 'नहीं मिल सकेगा', expired: 'नहीं बन सका' }, takeBack: 'वापस लें', dropsExtras: 'यह खाना रद्द करने पर इसके साथ मँगाई गई चीज़ें भी रद्द हो जाएँगी।', alsoCancelled: (list) => `यह भी रद्द हुआ: ${list}।`, undoNoExtras: 'वापस लाने पर सिर्फ़ प्लान का खाना लौटेगा।', dishGone: 'यह व्यंजन अब नहीं मिल रहा। कोई दूसरा चुनें।', extraNote: 'रेस्टोरेंट हाँ या ना कहेगा। इसका भुगतान अलग से होगा।', chooseDish: 'व्यंजन चुनें', soldToday: 'आज खत्म हो गया', noExtras: 'अभी कुछ और नहीं मँगाया जा सकता।',
  pause: 'कुछ दिन रोकें', pauseNote: 'बाहर जा रहे हैं? दो तारीखों के बीच का सारा खाना एक साथ रद्द करें।', pauseFrom: 'पहला दिन', pauseTo: 'आखिरी दिन', pauseDo: 'इन दिनों रोकें', pauseDone: (n) => `${n} बार का खाना रद्द हुआ`, pauseNone: 'इन तारीखों में रद्द करने के लिए कोई खाना नहीं है।', pauseLate: 'इन्हें रद्द करने का समय निकल गया', pauseDropsExtras: 'इन दिनों के खाने के साथ मँगाई गई चीज़ें भी रद्द हो जाएँगी।', pauseBack: 'रद्द हुआ खाना प्लान के अंत में जुड़ता है। उसे वापस लाने के लिए उस दिन को खोलें और “वापस लाएँ” दबाएँ।', done: 'ठीक है',
  notify: 'कल का खाना पहले जानें', notifyNote: 'हर शाम, बदलाव का समय खत्म होने से पहले सूचना पाएँ।', notifyOn: 'सूचनाएँ चालू करें', notifyOff: 'बंद करें', notifyIsOn: 'इस फ़ोन या कंप्यूटर पर सूचनाएँ चालू हैं।', notifyBlocked: 'सूचनाएँ ब्लॉक हैं। ब्राउज़र की सेटिंग में इस साइट के लिए इन्हें चालू करें, फिर यह पेज दोबारा खोलें।', notifyFail: 'सूचनाओं की सेटिंग नहीं बदल सकी। फिर कोशिश करें।',
  iosNote: 'iPhone या iPad पर सूचनाएँ पाने के लिए इस पेज को होम स्क्रीन पर जोड़ें:', iosSteps: ['ब्राउज़र में शेयर बटन दबाएँ।', '“होम स्क्रीन में जोड़ें” (Add to Home Screen) चुनें।', 'नए आइकन से प्लान खोलें और सूचनाएँ चालू करें।'],
};
const TEXT = { en, hi };

/** A date such as 2026-12-30, in the guest's language. Hindi months are written out, because their short forms are hard to read. */
export const dayText = (t, date, opts = { weekday: 'short', day: 'numeric', month: 'short' }) => new Date(`${date}T12:00:00+05:30`).toLocaleDateString(t.locale, { timeZone: 'Asia/Kolkata', ...opts, ...(t === hi && opts.month && { month: 'long' }) });
/** The name of a day of the week, where 0 is Sunday. */
export const weekdayText = (t, n, weekday = 'long') => dayText(t, `2023-01-0${n + 1}`, { weekday });
/** 20:00 as 8 PM, or रात 8 बजे. */
export function clockText(t, time) {
  const [h, m] = time.split(':').map(Number);
  const at = `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
  if (t === hi) return `${h < 12 ? 'सुबह' : h < 16 ? 'दोपहर' : h < 20 ? 'शाम' : 'रात'}\u00a0${at}\u00a0बजे`;
  return `${at}\u00a0${h < 12 ? 'AM' : 'PM'}`;
}

/** Interface labels in the guest's language. Dish names stay as the restaurant wrote them. */
export function useText() {
  const [lang, setLang] = useState(() => (localStorage.getItem('tk.lang') === 'hi' ? 'hi' : 'en'));
  useEffect(() => {
    document.documentElement.lang = lang;
    localStorage.setItem('tk.lang', lang);
    return () => { document.documentElement.lang = 'en'; };
  }, [lang]);
  const t = TEXT[lang];
  const picker = <div className="seg lang" role="group" aria-label={t.language}>{[['en', 'En', 'English'], ['hi', 'हि', 'हिन्दी']].map(([k, l, full]) => <button type="button" key={k} lang={k} aria-label={full} aria-pressed={lang === k} onClick={() => setLang(k)}>{l}</button>)}</div>;
  return [t, picker];
}
export function GuestLoading({ state, t, children }) {
  if (state.data) return children(state.data);
  if (state.error) return <div className="empty"><p role="alert">{state.error.message}</p><button type="button" onClick={state.reload}>{t.retry}</button></div>;
  return <p className="empty">{t.loading}</p>;
}
