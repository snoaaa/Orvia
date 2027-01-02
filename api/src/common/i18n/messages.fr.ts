/**
 * French texts of the errors a person can see in the portal or the mobile app (#305). The key is the English message
 * as it is thrown, `{name}` standing for a value. English stays the language of the code, the logs and the audit
 * trail; `HttpExceptionFilter` translates on the way out.
 *
 * `messages.fr.spec.ts` reads the sources and fails when an error has no French text.
 *
 * Validation messages start with the name of the field in both languages: the forms use it to place the message.
 */
export const FR_MESSAGES: Readonly<Record<string, string>> = {
  // General
  'Internal server error': 'Erreur interne du serveur',
  'An unexpected internal error occurred': 'Une erreur interne inattendue est survenue',
  'Bad Request': 'Requête incorrecte',
  Unauthorized: 'Authentification requise',
  Forbidden: 'Accès refusé',
  'Forbidden resource': 'Accès refusé',
  'Not Found': 'Introuvable',
  'File too large': 'Le fichier est trop volumineux',
  'Unexpected field': 'Champ de fichier inattendu',
  'ThrottlerException: Too Many Requests': 'Trop de requêtes. Réessayez dans un instant.',
  'Validation failed (uuid is expected)': 'Identifiant non valide',
  'Validation failed (uuid v 4 is expected)': 'Identifiant non valide',
  'Validation failed (numeric string is expected)': 'Un nombre est attendu',

  // Sign-in, session and permissions
  'Invalid credentials': 'Identifiants incorrects',
  'Setup token is required': "Le lien d'activation est obligatoire",
  'Invalid or expired setup token': "Le lien d'activation n'est pas valide ou a expiré",
  'Setup token has already been used': "Le lien d'activation a déjà été utilisé",
  'Setup token has expired': "Le lien d'activation a expiré",
  'Account is suspended': 'Le compte est suspendu',
  'Account suspended': 'Compte suspendu',
  'Account not activated': 'Compte non activé',
  'School is deactivated': "L'établissement est désactivé",
  'Password must be at least 8 characters long': 'Le mot de passe doit contenir au moins 8 caractères',
  'Password cannot exceed 128 characters': 'Le mot de passe ne peut pas dépasser 128 caractères',
  'Password must contain uppercase and lowercase letters, and at least one number or special character':
    'Le mot de passe doit contenir des majuscules, des minuscules et au moins un chiffre ou un caractère spécial',
  'Missing bearer token': "Jeton d'accès manquant",
  'Invalid or expired token': "Le jeton d'accès n'est pas valide ou a expiré",
  'Session has ended': 'La session est terminée',
  'Invalid refresh token': 'La session ne peut pas être prolongée. Reconnectez-vous.',
  'Session {id} not found': 'La session {id} est introuvable',
  'This access token is not attached to a session': "Ce jeton d'accès n'est lié à aucune session",
  'Missing authentication context': 'Authentification requise',
  'Requires one of roles: {roles}': "L'un de ces rôles est requis : {roles}",
  'Requires at least one permission of: {permissions}': 'Au moins une de ces permissions est requise : {permissions}',
  'Missing permission: {permissions}': 'Permission manquante : {permissions}',
  'Google authentication failed. Please try signing in again.':
    "L'authentification Google a échoué. Essayez de vous reconnecter.",
  'Your Google email address is not verified.': "Votre adresse e-mail Google n'est pas vérifiée.",
  'No Orvia account was found for this Google email. Please contact your school administrator.':
    "Aucun compte Orvia ne correspond à cet e-mail Google. Contactez l'administrateur de votre établissement.",
  'Administrator accounts must sign in with email and password.':
    'Les comptes administrateurs doivent se connecter avec un e-mail et un mot de passe.',
  'Your account has been suspended. Please contact your school administrator.':
    "Votre compte a été suspendu. Contactez l'administrateur de votre établissement.",
  'Your school is currently deactivated. Please contact your administrator.':
    'Votre établissement est actuellement désactivé. Contactez votre administrateur.',
  'Your Google email domain is not allowed for your school.':
    "Le domaine de votre e-mail Google n'est pas autorisé pour votre établissement.",
  'Access denied: the web portal is reserved for administrators and staff with document-management rights. Please use the Orvia mobile app.':
    "Accès refusé : le portail web est réservé aux administrateurs et au personnel qui gère les documents. Utilisez l'application mobile Orvia.",
  'Authentication failed': "L'authentification a échoué",

  // Files and images
  'Antivirus scanner service timed out': "L'analyse antivirus a pris trop de temps",
  'Antivirus scanner service unavailable: {reason}': "L'analyse antivirus est indisponible : {reason}",
  'An image file must be uploaded under the "file" field': 'Une image doit être envoyée dans le champ « file »',
  'A file must be uploaded under the "file" field': 'Un fichier doit être envoyé dans le champ « file »',
  'A PDF file must be uploaded under the "file" field': 'Un fichier PDF doit être envoyé dans le champ « file »',
  'A replacement file must be uploaded under the "file" field':
    'Un fichier de remplacement doit être envoyé dans le champ « file »',
  'Image size ({size} bytes) exceeds the maximum allowed size of {max} MB':
    "L'image ({size} octets) dépasse la taille maximale de {max} Mo",
  'Profile picture size ({size} bytes) exceeds the maximum allowed size of 5 MB':
    'La photo de profil ({size} octets) dépasse la taille maximale de 5 Mo',
  'File size ({size} bytes) exceeds the maximum allowed size of {max} bytes ({mb} MB)':
    'Le fichier ({size} octets) dépasse la taille maximale de {mb} Mo',
  'Unsupported image format. Allowed formats: JPEG, PNG, WebP, and HEIC.':
    "Format d'image non pris en charge. Formats acceptés : JPEG, PNG, WebP et HEIC.",
  'Unsupported profile picture format. Allowed formats: JPEG, PNG, WebP, and HEIC.':
    'Format de photo de profil non pris en charge. Formats acceptés : JPEG, PNG, WebP et HEIC.',
  'Unsupported image MIME type: {type}. Only JPEG, PNG, and HEIC are supported.':
    "Type d'image non pris en charge : {type}. Seuls JPEG, PNG et HEIC sont acceptés.",
  'Unsupported file type. Only PDF, Office documents (Word, Excel, PowerPoint), text, and images are allowed.':
    'Type de fichier non pris en charge. Seuls les PDF, les documents Office (Word, Excel, PowerPoint), les textes et les images sont acceptés.',
  'Malware detected: image is infected with {virus}': "Logiciel malveillant détecté : l'image est infectée par {virus}",
  'Malware detected: file is infected with {virus}': 'Logiciel malveillant détecté : le fichier est infecté par {virus}',
  'Uploaded file cannot be empty': 'Le fichier envoyé ne peut pas être vide',
  'Image buffer is empty': "L'image est vide",
  'Failed to convert HEIC image to OCR-supported format: {reason}': "L'image HEIC n'a pas pu être convertie : {reason}",
  'A file with identical content (SHA-256: {hash}) already exists in this space (document "{title}", version {version})':
    'Un fichier au contenu identique existe déjà dans cet espace (document « {title} », version {version})',
  'Images should be uploaded via the dedicated image upload endpoint (POST /documents/spaces/:spaceId/upload-image) for OCR processing.':
    "Les images doivent être envoyées avec l'import d'images, pour que leur texte soit lu.",
  'Only JPEG, PNG, and HEIC images are supported by this endpoint (detected: {type}). For PDF and office documents, use the document upload endpoint.':
    "Seules les images JPEG, PNG et HEIC sont acceptées ici (type détecté : {type}). Pour un PDF ou un document Office, utilisez l'import de documents.",
  'File not found in storage: {key}': 'Le fichier est introuvable dans le stockage',
  'Invalid byte range start': "La partie demandée du fichier n'est pas valide",
  'Profile picture storage is unavailable': 'Le stockage des photos de profil est indisponible',
  'Profile picture not found': 'Photo de profil introuvable',
  'Photo not found': 'Photo introuvable',

  // AR assistance
  'You cannot manage AR assistance for this school': "Vous ne pouvez pas gérer l'assistance AR de cet établissement",
  'You do not have access to this school': "Vous n'avez pas accès à cet établissement",
  'Space not found': 'Espace introuvable',
  'Invalid AR marker code': "Le code du marqueur AR n'est pas valide",
  'AR fiche not found': 'Fiche AR introuvable',
  'AR step not found': 'Étape AR introuvable',
  'AR intervention not found': 'Intervention AR introuvable',
  'Unknown AR step: {id}': 'Étape AR inconnue : {id}',
  'This step has no text to search for evidence': "Cette étape n'a pas de texte pour chercher une preuve",
  'Each step marker needs at least one finite coordinate or a label':
    "Chaque repère d'étape a besoin d'au moins une coordonnée ou d'un libellé",
  'Evidence document not found in the fiche space: {ids}':
    "Le document de preuve est introuvable dans l'espace de la fiche : {ids}",
  'Evidence version not found in the fiche space: {id}':
    "La version de preuve est introuvable dans l'espace de la fiche : {id}",
  'Evidence version does not belong to the step evidence document':
    "La version de preuve n'appartient pas au document de preuve de l'étape",
  'Could not generate a unique AR marker code': "Un code de marqueur AR unique n'a pas pu être créé",
  'annotations must be a JSON array of { x, y, label }': 'annotations : une liste JSON de { x, y, label } est attendue',
  'from must not be after to': 'La date de début ne peut pas être après la date de fin',
  '`from` must not be after `to`': 'La date de début ne peut pas être après la date de fin',
  'You cannot access this intervention photo': "Vous n'avez pas accès à cette photo d'intervention",

  // Users, roles and assignments
  'User not found': 'Utilisateur introuvable',
  'User with ID {id} not found': "L'utilisateur {id} est introuvable",
  "User with email '{email}' already exists": "Un utilisateur avec l'e-mail « {email} » existe déjà",
  "Email '{email}' is already in use": "L'e-mail « {email} » est déjà utilisé",
  "Email domain '@{domain}' is not allowed for this school":
    "Le domaine « @{domain} » n'est pas autorisé pour cet établissement",
  "Email domain '@{domain}' is not allowed for this user's school":
    "Le domaine « @{domain} » n'est pas autorisé pour l'établissement de cet utilisateur",
  "Unknown role '{role}'": 'Rôle inconnu : « {role} »',
  "Role '{name}' changed scope while the assignment was being created; retry the request":
    "La portée du rôle « {name} » a changé pendant la création de l'attribution. Réessayez.",
  "Role '{name}' changed scope while the assignment was being updated; retry the request":
    "La portée du rôle « {name} » a changé pendant la modification de l'attribution. Réessayez.",
  'User already has the {role} role in this school; use PATCH /identity/users/:id/role to change it':
    "L'utilisateur a déjà le rôle {role} dans cet établissement : modifiez ce rôle",
  'Cannot assign a user to a deactivated school': "Impossible d'attribuer un rôle dans un établissement désactivé",
  'Nothing to update: give a role and/or a groupId': 'Rien à modifier : indiquez un rôle ou un groupe',
  'Assignment with ID {id} not found': "L'attribution {id} est introuvable",
  'Cannot change an assignment in a deactivated school':
    'Impossible de modifier une attribution dans un établissement désactivé',
  'Cannot remove an assignment in a deactivated school':
    'Impossible de retirer une attribution dans un établissement désactivé',
  'Cannot remove the last school administrator of this school: assign another one first':
    "Impossible de retirer le dernier administrateur de cet établissement : désignez-en d'abord un autre",
  'You cannot assign a user who holds a higher-level role':
    'Vous ne pouvez pas modifier les rôles d’un utilisateur de niveau supérieur',
  'A platform role cannot be limited to a group': 'Un rôle de plateforme ne peut pas être limité à un groupe',
  'The group does not belong to this school': "Le groupe n'appartient pas à cet établissement",
  'You cannot suspend your own account': 'Vous ne pouvez pas suspendre votre propre compte',
  'You cannot reactivate your own account': 'Vous ne pouvez pas réactiver votre propre compte',
  'You can only suspend users whose schools you all administer':
    'Vous ne pouvez suspendre que les utilisateurs dont vous administrez tous les établissements',
  'You can only reactivate users whose schools you all administer':
    'Vous ne pouvez réactiver que les utilisateurs dont vous administrez tous les établissements',
  'You cannot suspend a user with a higher-level role':
    'Vous ne pouvez pas suspendre un utilisateur de niveau supérieur',
  'You cannot reactivate a user with a higher-level role':
    'Vous ne pouvez pas réactiver un utilisateur de niveau supérieur',
  'Only a suspended user can be reactivated (this user is still INVITED)':
    'Seul un utilisateur suspendu peut être réactivé (celui-ci est encore invité)',
  'schoolId is required: you can only invite users into your own school':
    "schoolId : l'établissement est obligatoire, vous ne pouvez inviter que dans le vôtre",
  'role requires schoolId': "role : un rôle demande aussi l'établissement",
  'groupId requires schoolId': "groupId : un groupe demande aussi l'établissement",
  'The group does not belong to the school of the invitation':
    "Le groupe n'appartient pas à l'établissement de l'invitation",
  'Only invited users can receive a new invitation email':
    'Seuls les utilisateurs invités peuvent recevoir une nouvelle invitation',
  'You cannot invite this user': 'Vous ne pouvez pas inviter cet utilisateur',
  'Cannot invite a user into a deactivated school': "Impossible d'inviter dans un établissement désactivé",
  'Nothing to update: provide fullName or email': "Rien à modifier : indiquez le nom ou l'e-mail",
  'A school admin cannot grant permissions to a user outside their school':
    "Un administrateur d'établissement ne peut pas donner de permissions à un utilisateur d'un autre établissement",
  'A school admin cannot revoke permissions for a user outside their school':
    "Un administrateur d'établissement ne peut pas retirer de permissions à un utilisateur d'un autre établissement",
  'Student accounts can never receive document management permissions':
    'Un compte élève ne peut jamais recevoir de permissions de gestion des documents',
  "Role '{id}' not found": 'Le rôle « {id} » est introuvable',
  'Role {id} not found': 'Le rôle {id} est introuvable',
  'A role that grants {permission} must have the platform scope':
    'Un rôle qui donne {permission} doit avoir la portée plateforme',
  'Only platform administrators may create roles': 'Seuls les administrateurs de la plateforme peuvent créer des rôles',
  'Only platform administrators may edit roles':
    'Seuls les administrateurs de la plateforme peuvent modifier des rôles',
  'Only platform administrators may delete roles':
    'Seuls les administrateurs de la plateforme peuvent supprimer des rôles',
  'Only platform administrators may list permissions':
    'Seuls les administrateurs de la plateforme peuvent voir la liste des permissions',
  "Role name '{name}' is reserved for system base roles": 'Le nom « {name} » est réservé aux rôles du système',
  "Role '{name}' already exists": 'Le rôle « {name} » existe déjà',
  'Unknown permission code(s): {codes}': 'Permissions inconnues : {codes}',
  'Unknown permission id(s): {ids}': 'Permissions inconnues : {ids}',
  "Permission '{code}' not found": 'La permission « {code} » est introuvable',
  'Nothing to update: send name, scope, permissions or permissionIds':
    'Rien à modifier : indiquez le nom, la portée ou les permissions',
  'Send either permissions (codes) or permissionIds (ids), not both':
    'Indiquez les permissions par code ou par identifiant, pas les deux',
  'System base roles cannot be edited': 'Les rôles du système ne peuvent pas être modifiés',
  'System base roles cannot be deleted': 'Les rôles du système ne peuvent pas être supprimés',
  "Cannot change the scope of role '{name}': still assigned to {count} user(s). Please reassign them first.":
    "La portée du rôle « {name} » ne peut pas changer : nombre d'utilisateurs qui l'ont encore : {count}. Donnez-leur d'abord un autre rôle.",
  "Cannot delete role '{name}': still assigned to {count} user(s). Please reassign them before deleting.":
    "Le rôle « {name} » ne peut pas être supprimé : nombre d'utilisateurs qui l'ont encore : {count}. Donnez-leur d'abord un autre rôle.",
  'Only a platform administrator can assign the {role} role':
    'Seul un administrateur de la plateforme peut attribuer le rôle {role}',
  'You cannot assign the {role} role: it is above your own level':
    'Vous ne pouvez pas attribuer le rôle {role} : il est au-dessus de votre niveau',
  'Full name cannot be empty': 'Le nom complet ne peut pas être vide',
  'Full name is required': 'Le nom complet est obligatoire',
  'Full name must be at least 2 characters long': 'Le nom complet doit contenir au moins 2 caractères',
  'Full name must not exceed 191 characters': 'Le nom complet ne peut pas dépasser 191 caractères',

  // Schools and their domains
  'School with ID {id} not found': "L'établissement {id} est introuvable",
  "School with ID '{id}' not found": "L'établissement {id} est introuvable",
  'School name cannot be empty': "Le nom de l'établissement ne peut pas être vide",
  'School name is required and cannot be empty': "Le nom de l'établissement est obligatoire",
  "School with name '{name}' already exists": 'Un établissement nommé « {name} » existe déjà',
  'School name or domain conflicts with another school':
    'Le nom ou le domaine est déjà utilisé par un autre établissement',
  'Only platform administrators may deactivate schools':
    'Seuls les administrateurs de la plateforme peuvent désactiver un établissement',
  'Only platform administrators may reactivate schools':
    'Seuls les administrateurs de la plateforme peuvent réactiver un établissement',
  'Only a platform administrator can create a school':
    'Seul un administrateur de la plateforme peut créer un établissement',
  "'{domain}' must be a domain name such as school.edu (not a shared suffix such as edu.cm)":
    '« {domain} » doit être un nom de domaine comme school.edu (pas un suffixe partagé comme edu.cm)',
  'domain must be a domain name such as school.edu (not a shared suffix such as edu.cm)':
    'domain : un nom de domaine comme school.edu est attendu (pas un suffixe partagé comme edu.cm)',
  "Domain '{domain}' is already assigned to another school":
    'Le domaine « {domain} » est déjà attribué à un autre établissement',
  "Domain '{domain}' overlaps '{other}', which belongs to another school":
    "Le domaine « {domain} » recoupe « {other} », qui appartient à un autre établissement",
  "Domain '{domain}' is already allowed for this school":
    'Le domaine « {domain} » est déjà autorisé pour cet établissement',
  "Domain '{domain}' is already covered by '{other}' for this school":
    'Le domaine « {domain} » est déjà couvert par « {other} » pour cet établissement',
  "Domain '{domain}' is already assigned to a school": 'Le domaine « {domain} » est déjà attribué à un établissement',
  'Domain with ID {id} not found for this school': 'Le domaine {id} est introuvable pour cet établissement',

  // Groups
  'Group with ID {id} not found': 'Le groupe {id} est introuvable',
  'Cannot create a group in a deactivated school': 'Impossible de créer un groupe dans un établissement désactivé',
  'Cannot update a group of a deactivated school': "Impossible de modifier un groupe d'un établissement désactivé",
  'Cannot delete a group of a deactivated school': "Impossible de supprimer un groupe d'un établissement désactivé",
  'Cannot change the members of a group of a deactivated school':
    "Impossible de modifier les membres d'un groupe d'un établissement désactivé",
  "A group named '{name}' already exists in this school":
    'Un groupe nommé « {name} » existe déjà dans cet établissement',
  'Nothing to update: provide name or type': 'Rien à modifier : indiquez le nom ou le type',
  'These users do not belong to the school of the group: {ids}':
    "Ces utilisateurs n'appartiennent pas à l'établissement du groupe : {ids}",
  'User {id} is not a member of this group': "L'utilisateur {id} n'est pas membre de ce groupe",

  // Spaces and documents
  'Space with ID {id} not found': "L'espace {id} est introuvable",
  "A space named '{name}' already exists in this school":
    'Un espace nommé « {name} » existe déjà dans cet établissement',
  'Cannot create a space in a deactivated school': 'Impossible de créer un espace dans un établissement désactivé',
  'Cannot update a space of a deactivated school': "Impossible de modifier un espace d'un établissement désactivé",
  'Cannot delete a space of a deactivated school': "Impossible de supprimer un espace d'un établissement désactivé",
  'Provide at least one field to update: name, description, language or privacy':
    'Indiquez au moins un champ à modifier : nom, description, langue ou confidentialité',
  'Cannot trigger indexing for a space of a deactivated school':
    "Impossible de lancer l'indexation d'un espace d'un établissement désactivé",
  'Document with ID {id} not found': 'Le document {id} est introuvable',
  'Document with ID {id} has no uploaded version to retry': "Le document {id} n'a pas de version à relancer",
  'Document with ID {id} has no uploaded version to reindex': "Le document {id} n'a pas de version à réindexer",
  'Document version {id} not found': 'La version {id} du document est introuvable',
  'Version {version} not found for document with ID {id}':
    'La version {version} est introuvable pour le document {id}',
  'Cannot retry document processing in a deactivated school':
    "Impossible de relancer le traitement dans un établissement désactivé",
  "Only versions in 'error' status can be retried (current status: '{status}')":
    'Seules les versions en erreur peuvent être relancées (statut actuel : {status})',
  'This document is not published to your school, role, class, group or account':
    "Ce document n'est pas publié pour votre établissement, votre rôle, votre classe, votre groupe ou votre compte",
  'Document title cannot be empty': 'Le titre du document ne peut pas être vide',
  'Invalid date format for document date': "La date du document n'est pas valide",
  'You do not have access to documents in this school': "Vous n'avez pas accès aux documents de cet établissement",
  'Historical document versions can only be accessed by document managers or when cited in your conversations':
    'Une ancienne version ne peut être ouverte que par les gestionnaires de documents, ou si elle est citée dans vos conversations',
  'Access rule {rule} not found on document {id}': "La règle d'accès {rule} est introuvable sur le document {id}",
  'School {id} is not the school of this document': "L'établissement {id} n'est pas celui de ce document",
  'Role {id} is a platform role; publish to a role of the school':
    "Le rôle {id} est un rôle de plateforme : publiez pour un rôle de l'établissement",
  "Group {id} is not a group of the document's school":
    "Le groupe {id} n'est pas un groupe de l'établissement du document",
  'Group {id} is not a class; publish to it as a group':
    "Le groupe {id} n'est pas une classe : publiez pour lui comme groupe",
  "User {id} has no role in the document's school":
    "L'utilisateur {id} n'a pas de rôle dans l'établissement du document",

  // Conversations and answers
  'Too many questions. Try again in {seconds} seconds.': 'Trop de questions. Réessayez dans {seconds} s.',
  'Too many questions. Try again in {seconds} second.': 'Trop de questions. Réessayez dans {seconds} s.',
  'Too many requests. Try again in {seconds} seconds.': 'Trop de requêtes. Réessayez dans {seconds} s.',
  'Too many requests. Try again in {seconds} second.': 'Trop de requêtes. Réessayez dans {seconds} s.',
  'Conversation with ID {id} not found': 'La conversation {id} est introuvable',
  'Message with ID {id} not found': 'Le message {id} est introuvable',
  'Saved answer with ID {id} not found': 'La réponse enregistrée {id} est introuvable',
  'Conversations can only be created for your own account':
    'Une conversation ne peut être créée que pour votre propre compte',
  'Only completed assistant answers can be saved': 'Seules les réponses terminées peuvent être enregistrées',
  'Only completed assistant answers can be shared': 'Seules les réponses terminées peuvent être partagées',
  'Only completed assistant answers can be reported': 'Seules les réponses terminées peuvent être signalées',
  'Shared answer not found or expired': 'La réponse partagée est introuvable ou a expiré',
  'Question cannot be blank': 'La question ne peut pas être vide',
  'The question is empty': 'La question est vide',
  'The question must be a text': 'La question doit être un texte',
  'The question is too long: {max} characters at most': 'La question est trop longue : {max} caractères au maximum',
  'The question must be plain text: files and binary content are not accepted':
    'La question doit être du texte : les fichiers ne sont pas acceptés',
  'The answer took too long to generate. Please try again.':
    'La réponse a pris trop de temps. Réessayez.',
  'The assistant has reached its limit for now. Please try again later.':
    "L'assistant a atteint sa limite pour le moment. Réessayez plus tard.",
  'The assistant is temporarily unavailable. Please try again shortly.':
    "L'assistant est momentanément indisponible. Réessayez dans un instant.",
  'The answer could not be generated. Please try again.': "La réponse n'a pas pu être générée. Réessayez.",
  'Invalid cursor': "Le point de reprise de la synchronisation n'est pas valide",

  // Validation: our own rules
  'name may only contain letters, digits, _ and -':
    'name : seuls les lettres, les chiffres, _ et - sont acceptés',
  'permissions must not contain duplicates (codes are trimmed before comparing)':
    'permissions : la liste contient un doublon',
  'permissionIds must not contain duplicates': 'permissionIds : la liste contient un doublon',
  'permission codes must not be blank': 'permissions : un code ne peut pas être vide',
  'settings must be an object': 'settings : un objet est attendu',
  'from must be a day (YYYY-MM-DD)': 'from : une date est attendue (AAAA-MM-JJ)',
  'to must be a day (YYYY-MM-DD)': 'to : une date est attendue (AAAA-MM-JJ)',

  // Validation: class-validator
  'property {field} should not exist': '{field} : ce champ n’est pas accepté',
  '{field} should not be empty': '{field} : ce champ est obligatoire',
  '{field} must be a string': '{field} : un texte est attendu',
  '{field} must be an email': '{field} : une adresse e-mail est attendue',
  '{field} must be a UUID': '{field} : un identifiant valide est attendu',
  '{field} must be an array': '{field} : une liste est attendue',
  '{field} must be an object': '{field} : un objet est attendu',
  '{field} must be a boolean value': '{field} : oui ou non est attendu',
  '{field} must be an integer number': '{field} : un nombre entier est attendu',
  '{field} must be a number conforming to the specified constraints': '{field} : un nombre est attendu',
  '{field} must be a valid ISO 8601 date string': '{field} : une date valide est attendue',
  '{field} must be a Date instance': '{field} : une date valide est attendue',
  '{field} must be one of the following values: {values}': '{field} : une de ces valeurs est attendue : {values}',
  '{field} must be longer than or equal to {min} characters': '{field} : {min} caractères au minimum',
  '{field} must be shorter than or equal to {max} characters': '{field} : {max} caractères au maximum',
  '{field} must not be less than {min}': '{field} : {min} au minimum',
  '{field} must not be greater than {max}': '{field} : {max} au maximum',
  '{field} must contain at least {min} elements': '{field} : nombre minimum d’éléments : {min}',
  '{field} must contain no more than {max} elements': '{field} : nombre maximum d’éléments : {max}',
  '{field} must contain at most {max} tags': '{field} : {max} étiquettes au maximum',
  "{field}'s elements must be unique": '{field} : la liste contient un doublon',
  "All {field}'s elements must be unique": '{field} : la liste contient un doublon',
};
