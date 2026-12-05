import React, { useEffect } from 'react';
import { CircleCheck, CircleX, Info, TriangleAlert, X } from 'lucide-react';
import AppIcon from './AppIcon';
import './Toast.css';

const Toast = ({ message, type = 'success', onClose, duration = 3000 }) => {
  useEffect(() => {
    if (duration > 0) {
      const timer = setTimeout(() => {
        onClose();
      }, duration);
      return () => clearTimeout(timer);
    }
  }, [duration, onClose]);

  return (
    <div className={`toast ${type}`}>
      <div className="toast-content">
        <span className="toast-icon">
          {type === 'success' && <AppIcon icon={CircleCheck} size={18} />}
          {type === 'error' && <AppIcon icon={CircleX} size={18} />}
          {type === 'warning' && <AppIcon icon={TriangleAlert} size={18} />}
          {type === 'info' && <AppIcon icon={Info} size={18} />}
        </span>
        <span className="toast-message">{message}</span>
      </div>
      <button className="toast-close" onClick={onClose} aria-label="Dismiss notification"><AppIcon icon={X} size={16} /></button>
    </div>
  );
};

export default Toast;
