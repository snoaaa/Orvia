import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { ListDocumentsQueryDto } from './list-documents-query.dto.js';

describe('ListDocumentsQueryDto tags (#111)', () => {
  const tagsOf = (tags: unknown) => {
    const dto = plainToInstance(ListDocumentsQueryDto, { tags });
    expect(validateSync(dto)).toEqual([]);
    return dto.tags;
  };

  it('splits a comma-separated value', () => {
    expect(tagsOf('math, exam')).toEqual(['math', 'exam']);
  });

  it('splits every value of a repeated parameter', () => {
    expect(tagsOf(['math,exam', 'Physics'])).toEqual(['math', 'exam', 'Physics']);
  });

  describe('status (#118)', () => {
    const statusOf = (status: unknown) => {
      const dto = plainToInstance(ListDocumentsQueryDto, { status });
      return { dto, errors: validateSync(dto).map((e) => e.property) };
    };

    it('takes one status, several comma-separated ones, or a repeated parameter', () => {
      expect(statusOf('error').dto.status).toEqual(['error']);
      expect(statusOf('pending, ocr,indexing').dto.status).toEqual(['pending', 'ocr', 'indexing']);
      expect(statusOf(['pending,ocr', 'segmentation']).dto.status).toEqual(['pending', 'ocr', 'segmentation']);
      expect(statusOf('pending,ocr').errors).toEqual([]);
    });

    it('refuses an unknown or repeated status', () => {
      expect(statusOf('pending,done').errors).toEqual(['status']);
      expect(statusOf('ocr,ocr').errors).toEqual(['status']);
    });

    it('leaves omitted status as undefined', () => {
      const dto = plainToInstance(ListDocumentsQueryDto, {});
      expect(validateSync(dto)).toEqual([]);
      expect(dto.status).toBeUndefined();
    });
  });
});
