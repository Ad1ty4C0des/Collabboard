import { createBrowserRouter, Link } from 'react-router';
import { RequireAuth } from './components/RequireAuth';
import { HomePage } from './features/auth/HomePage';
import { LoginPage } from './features/auth/LoginPage';
import { RegisterPage } from './features/auth/RegisterPage';

function NotFoundPage() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 bg-background p-4 text-foreground">
      <h1 className="text-lg font-semibold">Page not found</h1>
      <Link to="/" className="text-sm text-muted-foreground underline underline-offset-4">
        Go home
      </Link>
    </main>
  );
}

export const router = createBrowserRouter([
  {
    path: '/login',
    element: <LoginPage />,
  },
  {
    path: '/register',
    element: <RegisterPage />,
  },
  {
    element: <RequireAuth />,
    children: [
      {
        path: '/',
        element: <HomePage />,
      },
    ],
  },
  {
    path: '*',
    element: <NotFoundPage />,
  },
]);
