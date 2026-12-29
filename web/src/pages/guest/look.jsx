import { useEffect, useRef } from 'react';
import { CakeSlice, ChevronLeft, ChevronRight, CookingPot, CupSoda, Fish, Heart, Plus, Salad, Sandwich, Soup, UtensilsCrossed, Wheat } from 'lucide-react';
import { marked } from '../../../../shared/billing.js';
import { Diet, rupees } from '../../ui.jsx';
import burger from './photos/burger.webp';
import dessert from './photos/dessert.webp';
import drinks from './photos/drinks.webp';
import fries from './photos/fries.webp';
import hotdog from './photos/hotdog.webp';
import pizza from './photos/pizza.webp';
import wings from './photos/wings.webp';

export const photoUrl = (id) => `/api/public/photo/${id}`;

// A category without a dish photo borrows one of these pictures only when its name says the same thing.
const PICTURES = [[/burger/i, burger], [/pizza/i, pizza], [/hot ?dog/i, hotdog], [/wings/i, wings], [/fries/i, fries], [/dessert|cake|sweet/i, dessert], [/shake|soda|soft drink|cold drink|^drinks$|beverage/i, drinks]];
const ICONS = [[/sea ?food|fish|prawn|squid|crab/i, Fish], [/drink|beverage|juice|\btea|coffee|chai|shake|\bbar\b/i, CupSoda], [/dessert|sweet|cake|\bice\b/i, CakeSlice], [/soup/i, Soup], [/salad/i, Salad], [/bread|naan|roti/i, Wheat], [/burger|sandwich|wrap|roll/i, Sandwich], [/main|curry|rice|biryani|tandoor/i, CookingPot]];
const find = (list, name) => list.find(([re]) => re.test(name || ''))?.[1];

/** A dish photo, or a plain icon for its category. Never a picture of some other dish. */
export function DishPhoto({ item, category, className = '' }) {
  const Icon = find(ICONS, category) || UtensilsCrossed;
  return <span className={`photo ${className}`}>{item.photo ? <img src={photoUrl(item.photo)} alt="" loading="lazy" /> : <Icon aria-hidden="true" />}</span>;
}

/** One dish on a dark plate. Without a dish the plate is empty. It is decoration, so the food is always named in text beside it. */
export const Plate = ({ dish, className = '' }) => <span className={`dark-plate ${dish?.photo ? 'served' : ''} ${className}`} aria-hidden="true">{dish && <DishPhoto item={dish} category={dish.category} />}</span>;

/** The dish that stands for a meal: one with a photo when there is one. */
export const faceOf = (dishes) => dishes.find((d) => d.photo) || dishes[0];

/** A price in the display type, which has no rupee sign of its own. */
export const Price = ({ paise }) => <span className="money"><span className="rs">₹</span>{rupees(paise).replace('₹', '')}</span>;

/** Text and action, one large plate, and a rail to choose from. items are { key, name, note, dish, off }. */
export function Stage({ items, at, onPick, dishes, off, label, t, children }) {
  const rail = useRef();
  useEffect(() => {
    const list = rail.current;
    const one = list?.children[at];
    // Only the rail scrolls, never the page.
    list?.scrollTo({ left: one.offsetLeft - (list.clientWidth - one.offsetWidth) / 2, top: one.offsetTop - (list.clientHeight - one.offsetHeight) / 2 });
  }, [at]);
  const face = faceOf(dishes);
  const side = dishes.find((d) => d !== face);
  const turn = (by) => onPick(items[(at + by + items.length) % items.length].key);
  return (
    <section className="stage" aria-label={label}>
      <div className="say">{children}</div>
      <div className={off ? 'platter off' : 'platter'}><div key={`${items[at]?.key} ${face?.name}`}><Plate dish={face} />{side && <Plate dish={side} className="side" />}</div></div>
      {items.length > 1 && <>
        <div className="turn">
          <button type="button" aria-label={t.before} onClick={() => turn(-1)}><ChevronLeft aria-hidden="true" /></button>
          <p role="status"><span className="hear">{items[at].name}, {items[at].note}. </span>{t.countOf(at + 1, items.length)}</p>
          <button type="button" aria-label={t.after} onClick={() => turn(1)}><ChevronRight aria-hidden="true" /></button>
        </div>
        <ul className="thumbs" aria-label={label} ref={rail}>{items.map((x, i) => <li key={x.key}><button type="button" className={x.off ? 'off' : ''} aria-current={i === at} onClick={() => onPick(x.key)}><Plate dish={x.dish} /><span><strong>{x.name}</strong><small>{x.note}</small></span></button></li>)}</ul>
      </>}
    </section>
  );
}

/** A page with nothing to choose: a wrong link, or a plan that is over. */
export const EmptyPlate = ({ title, children }) => <section className="stage bare"><div className="platter"><div><Plate /></div></div><div className="say"><h2 className="title">{title}</h2>{children}</div></section>;

export function GuestHead({ title, sub, children }) {
  return <header className="guest-head"><span className="mark" aria-hidden="true">{[...title][0]}</span><div><h1>{title}</h1>{sub && <p>{sub}</p>}</div>{children}</header>;
}

/** Categories on a curve: the middle one sits highest and its neighbours drop away. */
export function CategoryArc({ categories, items, value, onPick, t }) {
  const list = useRef();
  const middle = Math.floor(categories.length / 2);
  const all = [...categories.slice(0, middle), { _id: '', name: t.all }, ...categories.slice(middle)];
  const centre = (el, behavior) => list.current.scrollTo({ left: el.offsetLeft + el.offsetWidth / 2 - list.current.clientWidth / 2, behavior });
  useEffect(() => {
    const el = list.current;
    let frame = 0;
    const draw = () => {
      frame = 0;
      const box = el.getBoundingClientRect();
      const half = Math.max(box.width / 2, 1);
      for (const b of el.children) {
        const r = b.getBoundingClientRect();
        const d = Math.min(1.4, Math.abs(r.left + r.width / 2 - box.left - half) / half);
        b.style.setProperty('--arc', `${(d * d * 34).toFixed(1)}px`);
      }
    };
    const queue = () => { frame ||= requestAnimationFrame(draw); };
    centre(el.querySelector('[aria-pressed=true]'), 'instant');
    draw();
    el.addEventListener('scroll', queue, { passive: true });
    window.addEventListener('resize', queue);
    return () => { cancelAnimationFrame(frame); el.removeEventListener('scroll', queue); window.removeEventListener('resize', queue); };
  }, []);
  const pick = (id) => (e) => {
    centre(e.currentTarget, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth');
    onPick(id);
  };
  return (
    <div className="arc"><div className="arc-list" ref={list} role="group" aria-label={t.categories}>{all.map((c) => {
      const own = c._id && items.find((i) => i.categoryId === c._id && i.photo);
      const src = own ? photoUrl(own.photo) : c._id && find(PICTURES, c.name);
      const Icon = (c._id && find(ICONS, c.name)) || UtensilsCrossed;
      return <button type="button" key={c._id} aria-pressed={value === c._id} onClick={pick(c._id)}><span className="photo">{src ? <img src={src} alt="" /> : <Icon aria-hidden="true" />}</span>{c.name}</button>;
    })}</div></div>
  );
}

export function DishCard({ item, category, markup, count, saved, t, onOpen, onAdd, onSave }) {
  const from = item.variants?.length ? Math.min(...item.variants.map((v) => v.price)) : item.price;
  return (
    <article className={`dish${item.available ? '' : ' out'}`}>
      <DishPhoto item={item} category={category} />
      <button type="button" className="heart" aria-pressed={saved} aria-label={`${t.save}: ${item.name}`} onClick={onSave}><Heart aria-hidden="true" /></button>
      <h3><Diet diet={item.diet} /><button type="button" className="open" aria-haspopup="dialog" onClick={onOpen}>{item.name}</button></h3>
      {(item.contains || item.description) && <p className="mute">{item.contains?.join(', ') || item.description}</p>}
      <div className="foot"><span className="price">{item.variants?.length > 1 && <small>{t.from} </small>}{rupees(marked(from, markup))}</span>
        {item.available ? <button type="button" className="add" aria-label={`${t.add}: ${item.name}`} onClick={onAdd}><Plus aria-hidden="true" /><span>{t.add}</span>{count > 0 && <b key={count}>{count}</b>}</button> : <strong className="sold">{t.soldOut}</strong>}</div>
    </article>
  );
}
