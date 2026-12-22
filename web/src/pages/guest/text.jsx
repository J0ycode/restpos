import { useEffect, useState } from 'react';
import '@fontsource-variable/urbanist/wght.css';
import '../../guest.css';

const en = {
  table: 'Table', order: 'Order', loading: 'Loading…', retry: 'Try again', close: 'Close', optional: 'optional',
  search: 'Search the menu', veg: 'Veg only', noMenu: 'The menu is not online yet.', noMatch: 'No dish matches your search.', add: 'Add', soldOut: 'Sold out',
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
};
const hi = {
  table: 'टेबल', order: 'ऑर्डर', loading: 'लोड हो रहा है…', retry: 'फिर कोशिश करें', close: 'बंद करें', optional: 'वैकल्पिक',
  search: 'मेन्यू में खोजें', veg: 'केवल शाकाहारी', noMenu: 'मेन्यू अभी ऑनलाइन नहीं है।', noMatch: 'आपकी खोज से कोई व्यंजन नहीं मिला।', add: 'जोड़ें', soldOut: 'खत्म हो गया',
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
};
const TEXT = { en, hi };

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
