import React from 'react';
import { PanelsTopLeft, Table2 } from 'lucide-react';
import AppIcon from './AppIcon';
import './ListViewToggle.css';

/**
 * Toggle between Table and Card list view. Uses useListViewPreference (persisted).
 */
function ListViewToggle({ view, setView, className = '' }) {
  return (
    <div className={`list-view-toggle ${className}`} role="group" aria-label="List view">
      <button
        type="button"
        className={`toggle-btn ${view === 'table' ? 'active' : ''}`}
        onClick={() => setView('table')}
        aria-pressed={view === 'table'}
        title="Table view — best for large lists"
      >
        <AppIcon icon={Table2} size={16} /> Table
      </button>
      <button
        type="button"
        className={`toggle-btn ${view === 'card' ? 'active' : ''}`}
        onClick={() => setView('card')}
        aria-pressed={view === 'card'}
        title="Card view"
      >
        <AppIcon icon={PanelsTopLeft} size={16} /> Card
      </button>
    </div>
  );
}

export default ListViewToggle;
