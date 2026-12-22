import { useSearchParams } from 'react-router-dom';
import { Page, Tabs, useApp } from '../ui.jsx';
import Accounts from './reports/Accounts.jsx';
import Activity from './reports/Activity.jsx';
import Compare from './reports/Compare.jsx';
import DayClose from './reports/DayClose.jsx';
import Gst from './reports/Gst.jsx';
import MenuPerformance from './reports/MenuPerformance.jsx';
import Outlets from './reports/Outlets.jsx';
import Standard from './reports/Standard.jsx';

const VIEWS = { sales: ['Reports', Standard], close: ['Day close', DayClose], compare: ['Compare', Compare], menu: ['Menu performance', MenuPerformance], activity: ['Unusual activity', Activity], gst: ['GST working file', Gst], accounts: ['Tally export', Accounts], outlets: ['All outlets', Outlets] };

export default function Reports() {
  const { user } = useApp();
  const [params, setParams] = useSearchParams();
  const views = Object.entries(VIEWS).filter(([k]) => k !== 'outlets' || user.role === 'owner');
  const [view, [, View]] = views.find(([k]) => k === params.get('view')) || views[0];
  return (
    <Page title="Reports">
      <Tabs value={view} onChange={(k) => setParams({ view: k }, { replace: true })} tabs={views.map(([k, [label]]) => [k, label])} />
      <View />
    </Page>
  );
}
