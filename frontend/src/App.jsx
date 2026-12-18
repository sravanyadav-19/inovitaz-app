import { Routes, Route } from 'react-router-dom';
import { Analytics } from '@vercel/analytics/react';
import { Toaster } from 'react-hot-toast';
import ErrorBoundary from './components/ErrorBoundary';
import Navbar from './components/Navbar';
import Footer from './components/Footer';
import ProtectedRoute from './components/ProtectedRoute';
import AdminRoute from './components/AdminRoute';
import ScrollToTop from './components/ScrollToTop';
import { SeoManager } from './seo/pageMeta';
import CookieConsent from './components/CookieConsent';
import SupportFab from './components/SupportFab';
import OrderPromoPopup from './components/OrderPromoPopup';
import { useCookieConsent } from './context/CookieConsentContext';

// Pages
import Home from './pages/Home';
import Projects from './pages/Projects';
import ProjectDetails from './pages/ProjectDetails';
import Login from './pages/Login';
import Signup from './pages/Signup';
import Dashboard from './pages/Dashboard';
import AdminDashboard from './pages/AdminDashboard';
import NotFound from './pages/NotFound';
import Support from './pages/Support';
import About from './pages/About';
import Privacy from './pages/Privacy';
import Terms from './pages/Terms';
import Refund from './pages/Refund';
import Cookies from './pages/Cookies';
import Security from './pages/Security';
import Cart from './pages/Cart';
import OrderHome from './pages/OrderHome';
import OrderForm from './pages/OrderForm';
import OrderTrack from './pages/OrderTrack';
import { isOrderHost } from './utils/host';
import VerifyEmail from './pages/VerifyEmail';
import ForgotPassword from './pages/ForgotPassword';
import ResetPassword from './pages/ResetPassword';

const toastStyle = {
  background: '#151b2d',
  color: '#ffffff',
  border: '1px solid #2e3447',
  boxShadow: '0 16px 40px rgba(0, 0, 0, 0.35)',
};

function App() {
  const { consent } = useCookieConsent();
  const onOrderHost = isOrderHost();

  return (
    <ErrorBoundary>
      <div className="min-h-screen flex flex-col">
        <ScrollToTop />
        <SeoManager />
        <Navbar />
        <main className="flex-grow">
          <Routes>
            {/* Public Routes */}
            {/* On order.inovitaz.in the root IS the build-ordering experience;
                the main-site marketing routes stay reachable at their paths. */}
            <Route path="/" element={onOrderHost ? <OrderHome /> : <Home />} />
            <Route path="/order/:projectId" element={<OrderForm />} />
            <Route path="/track" element={<OrderTrack />} />
            <Route path="/projects" element={<Projects />} />
            <Route path="/projects/:id" element={<ProjectDetails />} />
            <Route path="/login" element={<Login />} />
            <Route path="/signup" element={<Signup />} />
            <Route path="/verify-email" element={<VerifyEmail />} />
            <Route path="/forgot-password" element={<ForgotPassword />} />
            <Route path="/reset-password/:token" element={<ResetPassword />} />
            <Route path="/support" element={<Support />} />
            <Route path="/about" element={<About />} />
            <Route path="/privacy" element={<Privacy />} />
            <Route path="/terms" element={<Terms />} />
            <Route path="/refund" element={<Refund />} />
            <Route path="/cookies" element={<Cookies />} />
            <Route path="/security" element={<Security />} />
            <Route path="/cart" element={<Cart />} />

            {/* Protected Routes */}
            <Route
              path="/dashboard"
              element={
                <ProtectedRoute>
                  <Dashboard />
                </ProtectedRoute>
              }
            />

            {/* Admin Routes */}
            <Route
              path="/admin/*"
              element={
                <AdminRoute>
                  <AdminDashboard />
                </AdminRoute>
              }
            />

            {/* 404 */}
            <Route path="*" element={<NotFound />} />
          </Routes>
        </main>
        <Footer />
        <CookieConsent />
        <SupportFab />
        <OrderPromoPopup />
        <Toaster
          position="top-right"
          gutter={10}
          toastOptions={{
            duration: 4500,
            style: toastStyle,
            success: { iconTheme: { primary: '#4ae176', secondary: '#151b2d' } },
            error: { iconTheme: { primary: '#f87171', secondary: '#151b2d' } },
          }}
          ariaProps={{ role: 'status', 'aria-live': 'polite' }}
        />
        {/* Analytics loads only after the visitor accepts cookies. */}
        {consent === 'accepted' && <Analytics />}
      </div>
    </ErrorBoundary>
  );
}

export default App;
