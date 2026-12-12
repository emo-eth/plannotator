/**
 * The Inbox list opens on its "Needs you" tab (GRO-509), which hides every thread with nothing waiting on the person.
 * A DOM test of something else that draws the whole App seeds threads of any kind, so it starts on All (the whole live
 * list): import this before the App. The tab's own tests (packages/inbox/lifecycleTabs.test.tsx) keep the real default.
 */
import { chooseLifecycleTabForTests } from '../../packages/inbox/lifecycleView';

chooseLifecycleTabForTests('all');
