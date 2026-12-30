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

/** A page with one thing to say, beside a plate that is empty or carries a number. */
export const PlatePage = ({ on, children }) => <section className="stage bare"><div className="say">{children}</div><div className="platter"><div><Plate /></div>{on}</div></section>;

/** A page with nothing to choose: a wrong link, or a plan that is over. */
export const EmptyPlate = ({ title, children }) => <PlatePage><h2 className="title">{title}</h2>{children}</PlatePage>;

export function GuestHead({ title, sub, children }) {
  return <header className="guest-head"><div><h1>{title}</h1>{sub && <p>{sub}</p>}</div>{children}</header>;
}

/** The categories in one row of small plates. */
export function CategoryRow({ categories, items, value, onPick, t }) {
  const pick = (id) => (e) => {
    const b = e.currentTarget;
    const list = b.parentElement;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Only the row scrolls, never the page.
    list.scrollTo({ left: b.offsetLeft - (list.clientWidth - b.offsetWidth) / 2, behavior: calm ? 'instant' : 'smooth' });
    onPick(id);
  };
  return (
    <div className="kinds" role="group" aria-label={t.categories}>{[{ _id: '', name: t.all }, ...categories].map((c) => {
      const own = c._id && items.find((i) => i.categoryId === c._id && i.photo);
      const src = own ? photoUrl(own.photo) : c._id && find(PICTURES, c.name);
      const Icon = (c._id && find(ICONS, c.name)) || UtensilsCrossed;
      return <button type="button" key={c._id} aria-pressed={value === c._id} onClick={pick(c._id)}><span className={src ? 'dark-plate served' : 'dark-plate'} aria-hidden="true"><span className="photo">{src ? <img src={src} alt="" /> : <Icon />}</span></span>{c.name}</button>;
    })}</div>
  );
}

/** The few dishes shown on the large plate: those with a photo, then the first of each category, then the rest. Never one that is sold out. */
export function featuredDishes(items, categories) {
  const open = items.filter((i) => i.available);
  const firsts = categories.map((c) => open.find((i) => i.categoryId === c._id)).filter(Boolean);
  return [...new Set([...open.filter((i) => i.photo), ...firsts, ...open])].slice(0, 6);
}

/** The price of the cheapest size. */
export const lowest = (item) => (item.variants?.length ? Math.min(...item.variants.map((v) => v.price)) : item.price);

const AddButton = ({ item, count, className = '', t, onAdd, children }) => <button type="button" className={`add ${className}`} aria-label={`${t.add}: ${item.name}`} onClick={onAdd}>{children}<span>{t.add}</span>{count > 0 && <b key={count}>{count}</b>}</button>;

/** Name, price and Add for the dish on the large plate. */
export function DishWords({ item, category, markup, count, t, onAdd }) {
  const about = item.contains?.join(', ') || item.description;
  return <>
    <div className="lines-in" key={item._id}>
      <p className="eyebrow"><Diet diet={item.diet} names={t.diets} />{category}</p>
      <h2 className={item.name.length > 22 ? 'title long' : 'title'}>{item.name}</h2>
      {about && <p className="about">{about}</p>}
    </div>
    <div className="buy"><p className="cost"><span>{item.variants?.length > 1 && <small>{t.from} </small>}<Price paise={marked(lowest(item), markup)} /></span></p><AddButton {...{ item, count, t, onAdd }} className="primary" /></div>
  </>;
}

/** One line of the menu. Kept light, because a menu can have a hundred of them. */
export function DishRow({ item, category, markup, plain, count, saved, t, onOpen, onAdd, onSave }) {
  return (
    <article className={`dish${item.available ? '' : ' out'}`}>
      {!plain && <DishPhoto item={item} category={category} />}
      <div>
        <h3><Diet diet={item.diet} names={t.diets} /><button type="button" className="open" aria-haspopup="dialog" onClick={onOpen}>{item.name}</button></h3>
        {(item.contains || item.description) && <p className="mute">{item.contains?.join(', ') || item.description}</p>}
        <p className="price">{item.variants?.length > 1 && <small>{t.from} </small>}{rupees(marked(lowest(item), markup))}</p>
      </div>
      <button type="button" className="heart" aria-pressed={saved} aria-label={`${t.save}: ${item.name}`} onClick={onSave}><Heart aria-hidden="true" /></button>
      {item.available ? <AddButton {...{ item, count, t, onAdd }}><Plus aria-hidden="true" /></AddButton> : <strong className="sold">{t.soldOut}</strong>}
    </article>
  );
}
