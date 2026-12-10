import { createRoot } from 'react-dom/client';
import { initializeIcons } from '@fluentui/react';
import ProductCoverage from '../src/components/ProductCoverage';

initializeIcons();
createRoot(document.getElementById('root')!).render(
  <ProductCoverage machineId="00000000-0000-4000-8000-000000000001" canReview />,
);
