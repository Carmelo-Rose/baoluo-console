import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { Alert, Avatar, Badge, Breadcrumb, Button, Card, Checkbox, ConfigProvider, Descriptions, Drawer, Dropdown, Empty, Form, Input, InputNumber, Layout, Link, Menu, Modal, Popover, Radio, Select, Space, Spin, Statistic, Switch, Table, Tag, Textarea, Tooltip, Typography } from '@arco-design/web-vue';
import '@arco-design/web-vue/dist/arco.css';
import App from './App.vue';
import { router } from './router';
import './style.css';

const dark = localStorage.getItem('baoluo-theme') === 'dark';
document.body.setAttribute('arco-theme', dark ? 'dark' : 'light');
document.documentElement.style.colorScheme = dark ? 'dark' : 'light';

const app = createApp(App).use(createPinia());
for (const component of [Alert, Avatar, Badge, Breadcrumb, Button, Card, Checkbox, ConfigProvider, Descriptions, Drawer, Dropdown, Empty, Form, Input, InputNumber, Layout, Link, Menu, Modal, Popover, Radio, Select, Space, Spin, Statistic, Switch, Table, Tag, Textarea, Tooltip, Typography]) app.use(component);
app.use(router).mount('#app');
window.addEventListener('vite:preloadError', event => {
  // A retired lazy chunk after deployment needs a fresh entry.
  // Unsaved-edit beforeunload guards still protect the current page.
  event.preventDefault();
  window.location.reload();
});
