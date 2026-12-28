import type { DataResponse, UserDTO } from '@collabboard/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { qk } from '@/lib/queryKeys';

export function useMe() {
  return useQuery({
    queryKey: qk.me,
    queryFn: async (): Promise<UserDTO> => {
      const res = await api<DataResponse<{ user: UserDTO }>>('/auth/me');
      return res.data.user;
    },
    retry: false,
  });
}
