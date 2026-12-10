import { createBrowserRouter } from 'react-router';
import { useQuery } from '@tanstack/react-query';

type HealthResponse = { status: string };

function HomePage() {
  const { data, isPending, isError, error } = useQuery({
    queryKey: ['health'],
    queryFn: async (): Promise<HealthResponse> => {
      const res = await fetch('/api/health');
      if (!res.ok) {
        throw new Error(`Health check failed: ${res.status}`);
      }
      const json: unknown = await res.json();
      if (
        typeof json !== 'object' ||
        json === null ||
        !('status' in json) ||
        typeof json.status !== 'string'
      ) {
        throw new Error('Unexpected health response');
      }
      return { status: json.status };
    },
  });

  return (
    <main className="flex min-h-screen items-center justify-center bg-background text-foreground">
      <div className="rounded-lg border px-6 py-4 text-sm font-medium">
        {isPending && 'Checking API...'}
        {isError && `API error: ${error.message}`}
        {data && `API: ${data.status}`}
      </div>
    </main>
  );
}

export const router = createBrowserRouter([
  {
    path: '/',
    element: <HomePage />,
  },
]);
