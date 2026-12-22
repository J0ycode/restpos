/** A click-to-chat link. Ten-digit numbers are taken as Indian. */
export const waLink = (phone, text) => {
  const d = phone.replace(/\D/g, '').replace(/^0+/, '');
  return `https://wa.me/${d.length === 10 ? `91${d}` : d}?text=${encodeURIComponent(text)}`;
};
