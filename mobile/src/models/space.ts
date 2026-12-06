export interface AiModel {
  id: string;
  label: string;
  subtitle?: string;
}

export interface Space {
  id: string;
  name: string;
  description?: string | null;
  language?: string | null;
  privacy?: string | null;
  schoolId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface PaginatedSpaces {
  data: Space[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ListSpacesQuery {
  page?: number;
  limit?: number;
  search?: string;
  schoolId?: string;
}
